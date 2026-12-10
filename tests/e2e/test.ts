import { test as base, type BrowserContext } from "@playwright/test";

export { expect } from "@playwright/test";

export async function suppressDevReloads(context: BrowserContext) {
  await context.routeWebSocket(/\/_next\/hmr(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      // Keep React Server Component debug frames flowing while skipping Fast Refresh.
      if (typeof message === "string") {
        const { type } = JSON.parse(message);
        if (
          type === "reloadPage" ||
          type === "serverComponentChanges" ||
          type === "turbopack-message"
        ) {
          return;
        }
      }
      socket.send(message);
    });
  });
}

export const test = base.extend({
  context: async ({ context }, run) => {
    await suppressDevReloads(context);
    await run(context);
  },
});
