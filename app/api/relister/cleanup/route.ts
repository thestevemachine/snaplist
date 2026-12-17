import { NextResponse } from "next/server";
import { withAccount } from "@/lib/accounts/server";
import { currentAccount } from "@/lib/accounts/context";
import { cleanupCompletedPage } from "@/lib/relister/cleanup";
export const maxDuration = 240;
export const POST = withAccount(async () => {
  const account = currentAccount();
  if (!account?.owner) return NextResponse.json({ ok: false }, { status: 403 });
  let cursor: string | undefined, removed = 0, cleanedJobs = 0;
  for (let page = 0; page < 20; page++) {
    const result = await cleanupCompletedPage(cursor, account.id);
    removed += result.removed; cleanedJobs += result.cleanedJobs;
    if (!result.more) return NextResponse.json({ ok: true, removed, cleanedJobs });
    cursor = result.cursor;
  }
  return NextResponse.json({ ok: true, removed, cleanedJobs, more: true });
});
