import {NextResponse} from "next/server";
import {connectToDatabase} from "@/lib/db";
import {MintSession, type MintSessionDoc} from "@/lib/models/MintSession";
import {BindToken, generateHexToken} from "@/lib/models/BindToken";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {badRequest, notFound, requireVetSession} from "@/lib/staffApi";
import {preflightIssuance} from "@/lib/mint/preflight";
import {ISSUE_TX_REVERTED_MESSAGE, mongoReconcileDeps, reconcileAnchoredSession} from "@/lib/mint/reconcile";
import {readTxPoolStatus} from "@/lib/chainRead";
import {getServerEnv, requireEnv} from "@/lib/env";
import {hexAddress} from "@/lib/schemas/common";

const TOKEN_TTL_SECS = 600;
const CHAIN_UNREADABLE_MESSAGE = "Could not reach the chain to check the first try. Try again in a moment.";

/**
 * `POST /api/tags/issue/:sessionId/retry` - wp4-vet.md issuance step 7: re-arms a failed session
 * keeping the SAME dogTagId and identity leaves, issuing a fresh token. Re-runs the same
 * preflight as `start` (a wallet can lose its whitelist status between attempts) but never
 * touches the dogTagId counter - the whole point of retry is that the id is already safely
 * reserved and its root is (by construction of every failure path that reaches `error`) still
 * unset on chain.
 *
 * That last assumption is exactly what a session recovered from a worker restart (or one
 * re-checked here) can violate: `errorStage: "issue"`/`"verify"`/`"interrupted"` are only reached
 * AFTER a root was already sealed (`session.root` set), and if that root's `issueTag` transaction
 * actually landed on chain, the id's root is anchored FOREVER - re-arming would `$unset` `root`
 * and hand out a fresh token whose eventual `custodial-bind` can never seal (its own
 * `isRootStillUnset` re-check will always read false), permanently stranding the tag in
 * `seal_conflict`. So before re-arming anything, check whether that already happened -
 * `reconcileAnchoredSession`, the same check the worker's boot recovery and the confirm route
 * use - and short-circuit straight to `bound` if so, rather than manufacturing a retry that can
 * never succeed.
 *
 * A fresh token is given ONLY when the first try cannot land any more or never left: a chain that cannot be read (503 `chain_unreachable`) and a
 * first transaction that the node still knows without a block (409 `issue_pending`) are refused and leave the session as it was; the confirm route
 * (which tolerates a session in `error`) brings it to `bound` when the first transaction lands.
 */
export async function POST(request: Request, {params}: {params: Promise<{sessionId: string}>}) {
  const {response} = await requireVetSession();
  if (response) return response;

  const {sessionId} = await params;
  const body = await request.json().catch(() => null);
  const parsedOperator = hexAddress.safeParse((body as {operatorAddress?: unknown})?.operatorAddress);
  if (!parsedOperator.success) return badRequest("operatorAddress is required.");

  await connectToDatabase();
  const session = await MintSession.findOne({sessionId}).lean<MintSessionDoc>();
  if (!session) return notFound("Mint session not found.");
  if (session.status !== "error") {
    return badRequest("Only a session in error can be retried.");
  }

  if (session.root) {
    const settings = await getClinicSettings();
    let sbtAddress: `0x${string}` | undefined;
    try {
      sbtAddress = requireEnv("DOGTAG_SBT_ADDRESS") as `0x${string}`;
    } catch {
      sbtAddress = undefined;
    }
    if (sbtAddress && settings.cloneAddress) {
      const cloneAddress = settings.cloneAddress as `0x${string}`;
      const deps = mongoReconcileDeps(sbtAddress, cloneAddress);
      // Two passes at most: the second only when the node says the first transaction was MINED after the first reconcile read (the window between the
      // two reads), in which case the chain may hold the first root since a moment ago and the reconcile must be asked once more.
      for (let pass = 0; pass < 2; pass++) {
        const outcome = await reconcileAnchoredSession(session, cloneAddress, deps);
        if (outcome.reconciled) {
          return NextResponse.json({sessionId, status: "bound", dogTagId: outcome.dogTagIdDec, root: outcome.root});
        }
        if (outcome.reason === "reverted") {
          // Same reasoning as the confirm route: a confirmed revert means the root was never
          // anchored, so this session can go straight back to `ready` (retry `issueTag` with the
          // SAME token-free session) instead of this route's own "arm a fresh bind token" path below
          // - which would needlessly discard an already-bound profile tree and make the owner redo
          // the QR ceremony for no reason.
          return NextResponse.json({
            sessionId,
            status: "ready",
            dogTagId: session.dogTagIdDec,
            root: session.root,
            lastIssueError: ISSUE_TX_REVERTED_MESSAGE,
            // Same as confirm's own reverted branch (2026-09-25 fix round 2) - the failed tx kept for
            // the record next to the "Transaction failed" banner.
            lastFailedTxHash: session.txHash,
          });
        }
        if (outcome.reason === "chain-read-failed") {
          // Nothing is known about the first try: a fresh token would ask the owner for a SECOND root that the chain may never take.
          return NextResponse.json({error: {code: "chain_unreachable", message: CHAIN_UNREADABLE_MESSAGE}}, {status: 503});
        }
        if (outcome.reason !== "not-anchored" || !session.txHash) break;
        let pool: "pending" | "mined" | "unknown";
        try {
          pool = await readTxPoolStatus(session.txHash as `0x${string}`);
        } catch {
          return NextResponse.json({error: {code: "chain_unreachable", message: CHAIN_UNREADABLE_MESSAGE}}, {status: 503});
        }
        if (pool === "pending") {
          // The first transaction may still land; once it does the chain holds the FIRST root for ever. The session stays as it is.
          return NextResponse.json({error: {code: "issue_pending", message: "The first try is still on its way. Check again in a moment."}}, {status: 409});
        }
        // "unknown": dropped or never broadcast, it can never land: a fresh token. "mined": ask again once (the loop), the receipt exists now.
        if (pool === "unknown" || pass === 1) break;
      }
    }
  }

  const preflight = await preflightIssuance(parsedOperator.data as `0x${string}`);
  if (!preflight.ok) return badRequest(preflight.message);

  const now = Math.floor(Date.now() / 1000);
  const tokenExp = now + TOKEN_TTL_SECS;
  await MintSession.updateOne(
    {sessionId},
    {
      $set: {status: "pending", tokenExp},
      $unset: {errorStage: "", errorReason: "", root: "", boundLeaves: "", reservedLeafHashes: "", txHash: "", firstResolvedAt: ""},
    },
  );
  const token = generateHexToken();
  await BindToken.create({token, sessionId, exp: tokenExp, consumed: false});

  const baseUrl = getServerEnv().PUBLIC_BASE_URL ?? new URL(request.url).origin;
  return NextResponse.json({
    token,
    dogTagId: session.dogTagIdDec,
    sessionId,
    qr: `${baseUrl.replace(/\/$/, "")}/p/${token}`,
    ttlSecs: TOKEN_TTL_SECS,
  });
}
