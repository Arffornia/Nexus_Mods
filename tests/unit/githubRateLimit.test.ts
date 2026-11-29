import nock from "nock";
import { GithubReleasesAPI, GithubRateLimitError } from "@src/api/GithubReleasesAPI";
import { configureHttp } from "@src/utils/HttpClient";
import { HashTypes } from "@src/hash/HashTypes";
import { GH_API, CDN, makeGameDir, removeDir, sha256 } from "./helpers/fixtures";

const RELEASE = "/repos/o/r/releases/tags/edge";
const ETAG = 'W/"abc123"';
const RESET_EPOCH = 1795963200;

function release(content: string) {
    return { assets: [{ name: "c.jar", browser_download_url: `${CDN}/c.jar`, digest: `sha256:${sha256(content)}` }] };
}

const rateLimitHeaders = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(RESET_EPOCH) };

describe("GitHub Releases rate limit and ETag cache", () => {
    let cacheDir: string;

    beforeAll(() => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        jest.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterAll(() => jest.restoreAllMocks());
    beforeEach(() => { cacheDir = makeGameDir(); });
    afterEach(() => removeDir(cacheDir));

    it("sends If-None-Match with the cached ETag and uses the cache on 304", async () => {
        nock(GH_API).get(RELEASE).reply(200, release("C"), { ETag: ETAG });
        nock(GH_API).get(RELEASE).matchHeader("if-none-match", ETAG).reply(304);
        const api = new GithubReleasesAPI("mods", { cacheDir });
        await api.getModFile("o", "r", "edge", "c.jar");

        const modFile = await api.getModFile("o", "r", "edge", "c.jar");

        expect(modFile.getHash()).toBe(sha256("C"));
    });

    it("replaces the cache when the release changed", async () => {
        nock(GH_API).get(RELEASE).reply(200, release("C"), { ETag: ETAG });
        nock(GH_API).get(RELEASE).matchHeader("if-none-match", ETAG).reply(200, release("D"), { ETag: 'W/"new"' });
        nock(GH_API).get(RELEASE).matchHeader("if-none-match", 'W/"new"').reply(304);
        const api = new GithubReleasesAPI("mods", { cacheDir });
        await api.getModFile("o", "r", "edge", "c.jar");
        await api.getModFile("o", "r", "edge", "c.jar");

        const modFile = await api.getModFile("o", "r", "edge", "c.jar");

        expect(modFile.getHash()).toBe(sha256("D"));
    });

    it("throws a retryable GithubRateLimitError with the reset time when nothing is cached", async () => {
        nock(GH_API).get(RELEASE).reply(403, { message: "API rate limit exceeded" }, rateLimitHeaders);

        const result = new GithubReleasesAPI("mods", { cacheDir }).getModFile("o", "r", "edge", "c.jar");

        await expect(result).rejects.toMatchObject({
            name: "GithubRateLimitError",
            retryable: true,
            resetAt: new Date(RESET_EPOCH * 1000),
        });
    });

    it("falls back to the cached release when the rate limit is used up", async () => {
        nock(GH_API).get(RELEASE).reply(200, release("C"), { ETag: ETAG });
        nock(GH_API).get(RELEASE).reply(403, { message: "API rate limit exceeded" }, rateLimitHeaders);
        await new GithubReleasesAPI("mods", { cacheDir }).getModFile("o", "r", "edge", "c.jar");

        const modFile = await new GithubReleasesAPI("mods", { cacheDir }).getModFile("o", "r", "edge", "c.jar");

        expect(modFile.gethashType()).toBe(HashTypes.SHA256);
    });

    it("does not retry a rate-limited request", async () => {
        configureHttp({ retries: 3 });
        let calls = 0;
        nock(GH_API).get(RELEASE).times(4).reply(() => { calls++; return [429, {}, rateLimitHeaders]; });

        await expect(new GithubReleasesAPI().getModFile("o", "r", "edge", "c.jar")).rejects.toBeInstanceOf(GithubRateLimitError);

        expect(calls).toBe(1);
    });

    it("keeps a 403 that is not a rate limit as a plain HTTP error", async () => {
        nock(GH_API).get(RELEASE).reply(403, { message: "Forbidden" }, { "x-ratelimit-remaining": "42" });

        const result = new GithubReleasesAPI("mods", { cacheDir }).getModFile("o", "r", "edge", "c.jar");

        await expect(result).rejects.not.toBeInstanceOf(GithubRateLimitError);
    });

    it("asks GitHub once for concurrent lookups of the same release", async () => {
        let calls = 0;
        nock(GH_API).get(RELEASE).times(2).reply(() => { calls++; return [200, {
            assets: [...release("C").assets, { name: "e.jar", browser_download_url: `${CDN}/e.jar`, digest: null }],
        }]; });
        const api = new GithubReleasesAPI("mods", { cacheDir });

        await Promise.all([api.getModFile("o", "r", "edge", "c.jar"), api.getModFile("o", "r", "edge", "e.jar")]);

        expect(calls).toBe(1);
    });

    it("works without a cache directory, as before", async () => {
        nock(GH_API).get(RELEASE).reply(200, release("C"), { ETag: ETAG });

        const modFile = await new GithubReleasesAPI().getModFile("o", "r", "edge", "c.jar");

        expect(modFile.getUrl()).toBe(`${CDN}/c.jar`);
    });
});
