import type { WorkboardBoardSummary, WorkboardCard } from "@openclaw/workboard-contract";
import { isSubagentSessionKey, parseAgentSessionKey } from "openclaw/plugin-sdk/routing";

/** Board whose cards are owned per session via `metadata.automation.tenant`. */
export const LEDGER_BOARD_ID = "ledger";
const MAX_LISTED_CARDS = 20;
const MAX_PENDING_REPLIES = 256;

export const LEDGER_RULES = [
  "## Workboard ledger",
  `Open work lives on the Workboard \`${LEDGER_BOARD_ID}\` board. A card is owned by the session whose key is in its tenant field; claims are per session key.`,
  "- New open/blocked item for this session: workboard_create with boardId, tenant (your session key) and sourceUrl (the message id it came from).",
  "- Finished: workboard_complete with proof (command, url, commit, or the requester's approval quote). Moving a ledger card to done without proof is rejected.",
  "- Blocked on the user: workboard_move to blocked, reason in notes, label needs-damon. Never edit another session's cards.",
].join("\n");

type CardSource = {
  list(options: { boardId?: string }): Promise<WorkboardCard[]>;
  listBoards(): Promise<{ boards: WorkboardBoardSummary[] }>;
};

/** Cron runs (`…:cron:<job>:run:<id>`) own cards under their stable job key. */
export function ledgerOwnerKey(sessionKey: string | undefined): string | undefined {
  if (!sessionKey || isSubagentSessionKey(sessionKey)) {
    return undefined;
  }
  const rest = parseAgentSessionKey(sessionKey)?.rest;
  if (rest && /^cron:[^:]+:run:[^:]+$/.test(rest)) {
    return sessionKey.slice(0, sessionKey.toLowerCase().lastIndexOf(":run:"));
  }
  return sessionKey;
}

function cardOwner(card: WorkboardCard): string | undefined {
  return card.metadata?.automation?.tenant;
}

function isOpen(card: WorkboardCard): boolean {
  return card.status !== "done" && !card.metadata?.archivedAt;
}

function formatCard(card: WorkboardCard): string {
  return `- ${card.id.slice(0, 8)} [${card.status}] ${card.title}`;
}

export function createLedgerSessionContext(store: CardSource) {
  const pendingReplies = new Map<string, string>();

  const recordReply = (sessionKey: string | undefined, replyToId: string | undefined) => {
    if (!sessionKey) {
      return;
    }
    pendingReplies.delete(sessionKey);
    if (!replyToId) {
      return;
    }
    if (pendingReplies.size >= MAX_PENDING_REPLIES) {
      const oldest = pendingReplies.keys().next().value;
      if (oldest !== undefined) {
        pendingReplies.delete(oldest);
      }
    }
    pendingReplies.set(sessionKey, replyToId);
  };

  /** Undefined when the session is no ledger participant or no ledger board exists. */
  const buildTurnContext = async (
    rawSessionKey: string | undefined,
  ): Promise<{ rules: string; context?: string } | undefined> => {
    const replyToId = rawSessionKey ? pendingReplies.get(rawSessionKey) : undefined;
    if (rawSessionKey) {
      pendingReplies.delete(rawSessionKey);
    }
    const sessionKey = ledgerOwnerKey(rawSessionKey);
    if (!sessionKey) {
      return undefined;
    }
    const { boards } = await store.listBoards();
    if (!boards.some((board) => board.id === LEDGER_BOARD_ID)) {
      return undefined;
    }
    const cards = await store.list({ boardId: LEDGER_BOARD_ID });
    const sections: string[] = [];
    if (replyToId) {
      // Only the owner session learns about its card; never leak titles across sessions.
      const root = cards.find(
        (card) => card.sourceUrl === replyToId && cardOwner(card) === sessionKey,
      );
      if (root) {
        sections.push(
          `This message replies to the source of ledger card ${root.id.slice(0, 8)} "${root.title}" (status ${root.status}).`,
        );
      }
    }
    const mine = cards
      .filter((card) => cardOwner(card) === sessionKey && isOpen(card))
      .toSorted((left, right) => left.createdAt - right.createdAt);
    if (mine.length) {
      const shown = mine.slice(0, MAX_LISTED_CARDS).map(formatCard);
      if (mine.length > shown.length) {
        shown.push(`- …and ${mine.length - shown.length} more (workboard_list).`);
      }
      sections.push(["Your open ledger cards:", ...shown].join("\n"));
    }
    return { rules: LEDGER_RULES, ...(sections.length ? { context: sections.join("\n\n") } : {}) };
  };

  return { recordReply, buildTurnContext, pendingReplies };
}
