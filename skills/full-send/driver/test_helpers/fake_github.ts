export interface FakeGitHubServer {
  readonly apiBaseUrl: string;
  readonly stop: () => void;
}

export function startFakeGitHubServer(opts?: {
  readonly defaultBranch?: string;
  readonly admin?: boolean;
  readonly branchRules?: ReadonlyArray<Record<string, unknown>>;
  readonly handler?: (req: Request) => Response | Promise<Response> | null;
}): FakeGitHubServer {
  const defaultBranch = opts?.defaultBranch ?? "main";
  const admin = opts?.admin ?? false;
  const branchRules = opts?.branchRules ?? [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (opts?.handler) {
        const custom = await opts.handler(req);
        if (custom) return custom;
      }
      const url = new URL(req.url);
      if (req.method === "GET") {
        if (/^\/repos\/[^/]+\/[^/]+$/u.test(url.pathname)) {
          return new Response(
            JSON.stringify({
              default_branch: defaultBranch,
              permissions: { admin, push: true },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (/^\/repos\/[^/]+\/[^/]+\/rules\/branches\/[^/]+$/u.test(url.pathname)) {
          return new Response(JSON.stringify(branchRules), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      return new Response(JSON.stringify({ message: "Not Found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  return {
    apiBaseUrl: `http://127.0.0.1:${server.port}`,
    stop: () => {
      server.stop(true);
    },
  };
}
