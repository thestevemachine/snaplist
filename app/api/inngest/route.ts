import {relisterRetention,relisterTick,wakeRelister} from "@/lib/relister/worker";
import { after } from "next/server";
import {enabled as relisterEnabled} from "@/lib/relister/store";
import { cloudEnabled } from "@/lib/cloud/store";
import { serve } from "inngest/next";
import { inngest } from "@/lib/cloud/inngest";
import {
  generateDraft,
  expireBatches,
  dispatchQueued,
} from "@/lib/cloud/worker";
export const maxDuration = 300;
const handlers = serve({
  client: inngest,
  functions: [...(cloudEnabled() ? [generateDraft, expireBatches, dispatchQueued] : []),...(relisterEnabled() ? [relisterTick, relisterRetention] : [])],
});
export const { GET, POST } = handlers;
// A successful deployment sync must also resume already approved database
// work, rather than waiting for a new user click or the next cron occurrence.
export async function PUT(...args: Parameters<typeof handlers.PUT>) {
  const response = await handlers.PUT(...args);
  if (response.ok && relisterEnabled()) after(async () => {
    await wakeRelister();
  });
  return response;
}
