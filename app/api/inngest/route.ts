import {relisterRetention,relisterTick} from "@/lib/relister/worker";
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
export const { GET, POST, PUT } = handlers;
