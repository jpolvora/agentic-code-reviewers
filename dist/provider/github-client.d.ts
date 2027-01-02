import { type GithubPullRequestContextData } from './github-queries.js';
/**
 * GitHub rejects inline review comments whose line is outside the PR diff
 * hunk with 422 `pull_request_review_thread.line: could not be resolved`.
 * Only that specific validation failure is eligible for the PR-level fallback.
 */
export declare function isGithubOutOfDiffLineError(error: unknown): boolean;
/** `GITHUB_TOKEN` em Actions costuma falhar em `resolveReviewThread` mesmo com `pull-requests: write`. */
export declare function isGithubIntegrationAccessError(error: unknown): boolean;
export declare class GithubClient {
    readonly owner: string;
    readonly repository: string;
    readonly token: string;
    constructor(owner: string, repository: string, token: string);
    get baseUrl(): string;
    private headers;
    restGet<T>(path: string): Promise<T>;
    restPost<T>(path: string, body: unknown): Promise<T>;
    restPatch<T>(path: string, body: unknown): Promise<T>;
    graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
    private request;
    /**
     * Carrega threads de review, comentários de thread e comentários da PR com paginação completa.
     */
    fetchPullRequestContextData(pullRequestNumber: number, log?: (msg: string) => void): Promise<GithubPullRequestContextData>;
}
//# sourceMappingURL=github-client.d.ts.map