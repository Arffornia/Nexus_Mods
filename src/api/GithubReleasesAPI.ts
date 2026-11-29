import axios, { AxiosResponse } from 'axios';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ModFile } from '@src/ModFile';
import { assertPlainFileName } from '@src/utils/fileUtils';
import { HashTypes } from '@src/hash/HashTypes';
import { USER_AGENT } from './../utils/HttpUtils';
import { withRetry, getHttpOptions } from './../utils/HttpClient';

interface ReleaseAsset {
    name: string;
    browser_download_url: string;
    digest: string | null;
}

interface CachedRelease {
    url: string;
    etag: string;
    assets: ReleaseAsset[];
}

export interface GithubReleasesOptions {
    /**
     * Directory where release metadata is cached with its ETag. Later lookups send
     * `If-None-Match`, and GitHub does not count a 304 against the rate limit. When the
     * rate limit is reached, the cached metadata is used instead. Default: no cache.
     */
    cacheDir?: string | null;
}

/**
 * The GitHub REST API refused the request because the rate limit is used up
 * (60 requests per hour per IP without authentication). Retry after `resetAt`.
 */
export class GithubRateLimitError extends Error {
    public readonly retryable = true;
    public readonly resetAt: Date | null;
    public readonly url: string;

    constructor(url: string, resetAt: Date | null) {
        const when = resetAt ? ` Retry after ${resetAt.toISOString()}.` : '';
        super(`GitHub API rate limit exceeded for ${url}.${when}`);
        this.name = 'GithubRateLimitError';
        this.url = url;
        this.resetAt = resetAt;
    }
}

function header(response: AxiosResponse | undefined, name: string): string | undefined {
    const value = response?.headers?.[name];
    return typeof value === 'string' ? value : undefined;
}

function rateLimitResetOf(err: unknown): Date | null | undefined {
    const response = (err as { response?: AxiosResponse } | null)?.response;
    if (!response) {
        return undefined;
    }
    const remaining = header(response, 'x-ratelimit-remaining');
    // GitHub answers 403 or 429 for both the primary limit (remaining: 0) and secondary limits (retry-after).
    const isRateLimited = response.status === 429
        || (response.status === 403 && (remaining === '0' || header(response, 'retry-after') !== undefined));
    if (!isRateLimited) {
        return undefined;
    }
    // For a secondary limit, retry-after is the real wait; x-ratelimit-reset is the primary window.
    const retryAfter = Number(header(response, 'retry-after'));
    if (header(response, 'retry-after') !== undefined && Number.isFinite(retryAfter)) {
        return new Date(Date.now() + retryAfter * 1000);
    }
    const resetSeconds = Number(header(response, 'x-ratelimit-reset'));
    return Number.isFinite(resetSeconds) && resetSeconds > 0 ? new Date(resetSeconds * 1000) : null;
}

export class GithubReleasesAPI {
    private modDir: string;
    private cacheDir: string | null;
    // Several assets of one release are looked up concurrently: share one request per release URL.
    private inFlight = new Map<string, Promise<ReleaseAsset[]>>();
    private readonly apiBaseUrl: string = "https://api.github.com";

    constructor(modDirName: string = "mods", options: GithubReleasesOptions = {}) {
        this.modDir = modDirName;
        this.cacheDir = options.cacheDir ?? null;
    }

    private cachePath(releaseUrl: string): string | null {
        if (!this.cacheDir) {
            return null;
        }
        const key = crypto.createHash('sha1').update(releaseUrl).digest('hex');
        return path.join(this.cacheDir, `${key}.json`);
    }

    private readCache(releaseUrl: string): CachedRelease | null {
        const file = this.cachePath(releaseUrl);
        if (!file) {
            return null;
        }
        try {
            const cached = JSON.parse(fs.readFileSync(file, 'utf8')) as CachedRelease;
            const isValid = cached.url === releaseUrl && typeof cached.etag === 'string' && Array.isArray(cached.assets)
                && cached.assets.every(a => typeof a?.name === 'string' && typeof a?.browser_download_url === 'string');
            return isValid ? cached : null;
        } catch {
            return null;
        }
    }

    private writeCache(entry: CachedRelease): void {
        const file = this.cachePath(entry.url);
        if (!file) {
            return;
        }
        const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(tmp, JSON.stringify(entry));
            fs.renameSync(tmp, file);
        } catch (err) {
            fs.rmSync(tmp, { force: true });
            console.warn(`Could not cache GitHub release metadata for ${entry.url}:`, err);
        }
    }

    private async fetchAssets(releaseUrl: string): Promise<ReleaseAsset[]> {
        const cached = this.readCache(releaseUrl);
        const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
        if (cached?.etag) {
            headers['If-None-Match'] = cached.etag;
        }

        let response: AxiosResponse;
        try {
            response = await withRetry(async () => {
                try {
                    return await axios.get(releaseUrl, {
                        headers,
                        timeout: getHttpOptions().timeoutMs,
                        validateStatus: status => (status >= 200 && status < 300) || status === 304,
                    });
                } catch (err) {
                    // Converted inside the retry loop so a used-up quota is not retried (and not burnt further).
                    const resetAt = rateLimitResetOf(err);
                    throw resetAt === undefined ? err : new GithubRateLimitError(releaseUrl, resetAt);
                }
            }, `GitHub ${releaseUrl}`);
        } catch (err) {
            if (err instanceof GithubRateLimitError && cached) {
                console.warn(`${err.message} Using the cached release metadata.`);
                return cached.assets;
            }
            throw err;
        }

        if (response.status === 304) {
            if (!cached) {
                throw new Error(`GitHub answered 304 for ${releaseUrl} without a cached release.`);
            }
            return cached.assets;
        }

        const assets: ReleaseAsset[] = (response.data?.assets ?? []).map((asset: ReleaseAsset) => ({
            name: asset.name,
            browser_download_url: asset.browser_download_url,
            digest: asset.digest ?? null,
        }));
        const etag = header(response, 'etag');
        if (etag) {
            this.writeCache({ url: releaseUrl, etag, assets });
        }
        return assets;
    }

    /**
     * Retrieves a ModFile object from a GitHub Release registry, including its SHA256 hash.
     *
     * @param {string} owner - The repository owner (e.g., "Arffornia").
     * @param {string} repoName - The repository name (e.g., "Arffornia_Mods").
     * @param {string} tag - The release's tag (e.g., "v1.0.0" or "latest").
     * @param {string} assetName - Name of the asset to download (e.g., "arffornia-1.0.0.jar").
     * @returns {Promise<ModFile>} A promise that resolves to a ModFile object.
     * @throws {GithubRateLimitError} When the API rate limit is used up and nothing is cached.
     */
    public async getModFile(owner: string, repoName: string, tag: string, assetName: string): Promise<ModFile> {
        let releaseUrl = `${this.apiBaseUrl}/repos/${owner}/${repoName}/releases/`;

        if (tag.toLowerCase() === 'latest') {
            releaseUrl += 'latest';
        } else {
            releaseUrl += `tags/${tag}`;
        }

        try {
            let pending = this.inFlight.get(releaseUrl);
            if (!pending) {
                pending = this.fetchAssets(releaseUrl).finally(() => this.inFlight.delete(releaseUrl));
                this.inFlight.set(releaseUrl, pending);
            }
            const assets = await pending;

            const mainAsset = assets.find(asset => asset.name === assetName);
            if (!mainAsset) {
                throw new Error(`Asset '${assetName}' not found in release '${tag}'.`);
            }

            let hash = '';
            let hashType = HashTypes.NONE;

            if (mainAsset.digest && typeof mainAsset.digest === 'string') {
                const digestParts = mainAsset.digest.split(':');
                if (digestParts.length >= 2 && digestParts[0] === 'sha256') {
                    hash = digestParts[1];
                    hashType = HashTypes.SHA256;
                }
            }

            return new ModFile(
                path.join(this.modDir, assertPlainFileName(mainAsset.name)),
                hash,
                hashType,
                mainAsset.browser_download_url
            );

        } catch (err) {
            console.error(`Failed to fetch mod from GitHub Releases for ${repoName} (tag: ${tag}):`, err);
            throw err;
        }
    }
}
