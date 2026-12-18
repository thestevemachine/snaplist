import { describe, it, expect, vi } from "vitest";
import {
  advance,
  TemporaryError,
  AuthorizationError,
  type Repository,
} from "../../lib/relister/engine";
import { preview } from "../../lib/relister/jobs";
import { Simulation, sampleListing } from "../../lib/relister/simulation";
import type { Job } from "../../lib/relister/domain";
function fixture() {
  const job = preview(
    "account",
    "SIMULATION",
    [sampleListing("100000000001")],
    "6",
  );
  job.confirmed = true;
  const saved: Job[] = [];
  const repo: Repository = {
    save: async (j) => {
      saved.push(structuredClone(j));
    },
    lock: async () => true,
  };
  return { job, saved, repo };
}
describe("durable re-list simulation", () => {
  it("allows only read-only postcheck recovery after a live mutation grant expires", async () => {
    const { job, repo, saved } = fixture();
    const adapter = new Simulation(job.rows);
    const row = job.rows[0];
    row.backup = await adapter.backup(row, "account");
    row.phase = "created";
    row.newId = "SIM-confirmed";
    row.createAttempted = true;
    job.mode = "live";
    repo.authorized = async () => false;
    adapter.end = async () => {
      throw Error("must not end");
    };
    adapter.create = async () => {
      throw Error("must not create");
    };
    await advance(job, row, adapter, repo);
    expect(saved.at(-1)?.rows[0].phase).toBe("completed");
    row.phase = "ready";
    await expect(advance(job, row, adapter, repo)).rejects.toThrow(
      "nicht freigegeben",
    );
  });
  it("persists clearing an earlier error only after a successful postcheck", async () => {
    const { job, repo, saved } = fixture();
    const adapter = new Simulation(job.rows);
    const row = job.rows[0];
    row.backup = await adapter.backup(row, "account");
    row.newId = "SIM-confirmed";
    row.phase = "created";
    row.error = "Previous mismatch";
    adapter.compare = async () => false;
    await advance(job, row, adapter, repo);
    expect(saved.at(-1)?.rows[0].phase).toBe("review");
    expect(saved.at(-1)?.rows[0].error).toBeTruthy();
    row.phase = "created";
    adapter.compare = async () => true;
    await advance(job, row, adapter, repo);
    expect(saved.at(-1)?.rows[0].phase).toBe("completed");
    expect(saved.at(-1)?.rows[0].error).toBeUndefined();
  });
  it("completes backup through postcheck with immutable discounted price", async () => {
    const { job, repo, saved } = fixture();
    await advance(job, job.rows[0], new Simulation(job.rows), repo);
    expect(job.rows[0].phase).toBe("completed");
    expect(job.rows[0].targetCents).toBe(4699);
    expect(saved.some((j) => j.rows[0].phase === "end_requested")).toBe(true);
    expect(job.rows[0].backup!.images[0].sha256).toHaveLength(64);
  });
  it.each(["end", "create"] as const)(
    "recovers %s timeout after serialized process restart without duplicate creation",
    async (fault) => {
      const { job, repo } = fixture();
      await advance(
        job,
        job.rows[0],
        new Simulation(job.rows, undefined, fault),
        repo,
      );
      const resumed = JSON.parse(JSON.stringify(job)) as Job;
      resumed.rows[0].nextAttemptAt = 0;
      await advance(
        resumed,
        resumed.rows[0],
        new Simulation(resumed.rows),
        repo,
      );
      expect(resumed.rows[0].phase).toBe("completed");
      expect(resumed.rows[0].targetCents).toBe(4699);
      expect(resumed.rows[0].uuid).toBe(job.rows[0].uuid);
    },
  );
  it("does not end after price changes", async () => {
    const { job, repo } = fixture(),
      adapter = new Simulation(job.rows);
    adapter.read = async () => ({
      ...sampleListing("100000000001"),
      priceCents: 5000,
    });
    await advance(job, job.rows[0], adapter, repo);
    expect(job.rows[0].phase).toBe("skipped");
    expect(job.rows[0].backup).toBeUndefined();
  });
  it("does not end when paused or locked by another job", async () => {
    const { job, repo } = fixture();
    job.paused = true;
    await advance(job, job.rows[0], new Simulation(job.rows), repo);
    expect(job.rows[0].phase).toBe("selected");
    job.paused = false;
    repo.lock = async () => false;
    await advance(job, job.rows[0], new Simulation(job.rows), repo);
    expect(job.rows[0].phase).toBe("skipped");
  });
  it("rechecks unclear creation without republishing, then bounds retries", async () => {
    const { job, repo } = fixture(),
      a = new Simulation(job.rows);
    job.rows[0].createAttempted = true;
    a.reconcile = async () => "unknown";
    await advance(job, job.rows[0], a, repo);
    expect(job.rows[0].phase).toBe("create_requested");
    expect(job.rows[0].newId).toBeUndefined();
    job.rows[0].nextAttemptAt = 0;
    job.rows[0].attempts = 5;
    await advance(job, job.rows[0], a, repo);
    expect(job.rows[0].phase).toBe("review");
    expect(job.rows[0].error).toContain("Originalangebot beendet");
  });
  it("pauses on expired authorization and bounds rate-limit retries", async () => {
    const { job, repo } = fixture(),
      a = new Simulation(job.rows);
    a.read = async () => {
      throw new AuthorizationError();
    };
    await advance(job, job.rows[0], a, repo);
    expect(job.paused).toBe(true);
    job.paused = false;
    a.read = async () => {
      throw new TemporaryError();
    };
    job.rows[0].attempts = 5;
    await advance(job, job.rows[0], a, repo);
    expect(job.rows[0].phase).toBe("skipped");
  });
  it("blocks live calls even if a client forges mode", async () => {
    const { job, repo } = fixture();
    job.mode = "live";
    const adapter = new Simulation(job.rows);
    const end = vi.spyOn(adapter, "end"), create = vi.spyOn(adapter, "create");
    await advance(job, job.rows[0], adapter, repo);
    expect(job.rows[0].phase).toBe("skipped");
    expect(job.rows[0].error).toContain("Live-Freigabe fehlt");
    expect(end).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
  it("blocks missing backup images and a sale in the transition", async () => {
    const f = fixture(),
      a = new Simulation(f.job.rows);
    a.backup = async () => ({
      ...(await new Simulation(f.job.rows).backup(f.job.rows[0], "account")),
      images: [],
    });
    await advance(f.job, f.job.rows[0], a, f.repo);
    expect(f.job.rows[0].phase).toBe("skipped");
    const g = fixture(),
      b = new Simulation(g.job.rows),
      read = b.read.bind(b);
    b.read = async (id) => ({
      ...(await read(id)),
      sold: g.job.rows[0].phase === "end_requested" ? 1 : 0,
    });
    await advance(g.job, g.job.rows[0], b, g.repo);
    expect(g.job.rows[0].phase).toBe("review");
    expect(g.job.rows[0].newId).toBeUndefined();
  });
});
it("accepts an explicitly approved existing price without changing the saved creation request", async () => {
  const { job, repo } = fixture();
  const row = job.rows[0], adapter = new Simulation(job.rows);
  row.backup = await adapter.backup(row, job.account);
  row.outgoing = structuredClone(row.backup.payload);
  const outgoing = structuredClone(row.outgoing);
  row.phase = "created"; row.newId = "100000000002"; row.recoveryRequired = true;
  row.acceptExistingPrice = true;
  const target = row.targetCents;
  adapter.read = async () => ({ ...row.listing, priceCents: 5599 });
  adapter.compare = vi.fn(async (_id: string, _backup: unknown, price: number, payload?: { StartPrice: string }) => price === 5599 && payload?.StartPrice === "55.99");
  adapter.end = vi.fn(); adapter.create = vi.fn();
  await advance(job, row, adapter, repo);
  expect(row.phase).toBe("completed");
  expect(row.acceptedPriceCents).toBe(5599);
  expect(row.targetCents).toBe(target);
  expect(row.outgoing).toEqual(outgoing);
  expect(adapter.end).not.toHaveBeenCalled(); expect(adapter.create).not.toHaveBeenCalled();
});
it("does not skip other mismatches when accepting the existing price", async () => {
  const { job, repo } = fixture();
  const row = job.rows[0], adapter = new Simulation(job.rows);
  row.backup = await adapter.backup(row, job.account);
  row.phase = "created"; row.newId = "100000000002"; row.recoveryRequired = true; row.acceptExistingPrice = true;
  adapter.read = async () => ({ ...row.listing, priceCents: 5599 });
  adapter.compare = async () => false;
  await advance(job, row, adapter, repo);
  expect(row.phase).toBe("review"); expect(row.recoveryRequired).toBe(true);
  expect(row.acceptedPriceCents).toBeUndefined();
});

it('skips a pre-publication listing error and completes the next item without pausing',async()=>{
 const {job,repo}=fixture();const second=preview('account','SIMULATION',[sampleListing('100000000002')],'6').rows[0];job.rows.push(second);
 const adapter=new Simulation(job.rows);const verify=adapter.verify.bind(adapter);let calls=0;
 adapter.verify=async(...args)=>{if(++calls===1)throw Error('eBay 21920447: Versandservice nicht geeignet');return verify(...args);};
 const pause=vi.fn(async()=>{});repo.pause=pause;
 await advance(job,job.rows[0],adapter,repo);
 expect(job.rows[0].phase).toBe('skipped');expect(job.rows[0].error).toContain('21920447');expect(job.paused).toBe(false);expect(pause).not.toHaveBeenCalled();
 expect(job.rows[0].history.some(h=>h.phase==='end_requested')).toBe(false);
 await advance(job,second,adapter,repo);expect(second.phase).toBe('completed');
});

it("automatically reconciles a secured ambiguous creation with the same UUID and payload", async () => {
 const {job,repo}=fixture();const a=new Simulation(job.rows);const row=job.rows[0];
 row.backup=await a.backup(row,"account");row.outgoing={...row.backup.payload,StartPrice:(row.targetCents/100).toFixed(2)};
 row.phase="create_requested";row.createAttempted=true;row.recoveryPackage={path:"secured",sha256:"digest",verifiedAt:new Date().toISOString()};
 job.mode="live";repo.authorized=async()=>true;
 a.read=async()=>({...row.backup!.listing,active:false});a.compare=async()=>true;
 const create=vi.fn(async()=>"100000000002");a.create=create;
 a.reconcile=async(_uuid,context)=>context?.retrySameUuid?context.retrySameUuid():"unknown";
 await advance(job,row,a,repo);
 expect(create).toHaveBeenCalledWith(row.outgoing,row.uuid);expect(create).toHaveBeenCalledOnce();
 expect(row.automaticCreateRetries).toBe(1);expect(row.phase).toBe("completed");expect(job.paused).toBe(false);
});

it.each(["old", "exhausted"])("does not automatically replay %s creation requests",async(reason)=>{
 const {job,repo}=fixture();const a=new Simulation(job.rows);const row=job.rows[0];
 row.backup=await a.backup(row,"account");row.outgoing=row.backup.payload;row.phase="create_requested";row.createAttempted=true;
 row.recoveryPackage={path:"secured",sha256:"digest",verifiedAt:new Date().toISOString()};job.mode="live";repo.authorized=async()=>true;
 if(reason==="old")job.createdAt=new Date(Date.now()-25*60*60*1000).toISOString();else row.automaticCreateRetries=2;
 a.read=async()=>({...row.backup!.listing,active:false});a.create=vi.fn();
 a.reconcile=async(_uuid,context)=>{expect(context?.retrySameUuid).toBeUndefined();return "unknown";};
 await advance(job,row,a,repo);expect(a.create).not.toHaveBeenCalled();expect(row.phase).toBe("create_requested");
});
