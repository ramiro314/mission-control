import { decisionField } from "@shared/voice-form-inbox.ts";
import type { HintName } from "@shared/inbox.ts";
import { VOICE_CARD_FILL_FLAG } from "@shared/voice.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { PlanVoiceHint } from "./VoiceAnswerFooter.tsx";
import { VoiceIcon } from "./VoiceCardView.tsx";
import { ordinal, spokenOrdinal, optionLetter } from "@shared/voice-answers.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessageSquare } from "lucide-react";
import { Icon } from "./Icon.tsx";
import type { PlanDecision, PlanDecisionAnswer } from "@shared/types.ts";
import { CHAT_ABOUT_IT, formatResponse, selectedOptions } from "@shared/review-item.ts";
import { mergeDecisionText } from "@shared/request-input.ts";
import { isAnswered } from "../lib/reviews.ts";
import { ForemanPickMark } from "./ForemanRecommendation.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { InlineLinks } from "./InlineLinks.tsx";
import { plainLinkText } from "@shared/inbox-links.ts";
import { readReviewDraft, type DecisionAnswer, type DecisionAnswers } from "../lib/review-drafts.ts";

export interface PlanVoiceSubmission { submitId: string; claim: string; work?: Promise<void> }

/**
 * Per-decision answer state: the review draft's shape (`DecisionAnswer`), with `note`
 * optional because the opening state never has one.
 */
type Answer = Omit<DecisionAnswer, "note"> & { note?: string };
type Answers = Record<string, Answer>;

const EMPTY: Answer = { selected: [], other: "", note: "" };

/** Mirrors the review-draft store's emptiness rule: an answer map it would forget. */
function isUntouched(answers: Answers): boolean {
  return Object.values(answers).every(
    (a) => a.selected.length === 0 && !a.other && !a.note && !a.chat,
  );
}

/** Unified text value for one decision, adopting any legacy parked `note` without losing text. */
function decisionText(answer: Answer | undefined): string {
  return mergeDecisionText(answer);
}

/** Stable inside one review form, shared with its Foreman recommendation matcher. */
export function decisionChoiceKey(decisionId: string, optionId: string): string {
  return `${decisionId}:${optionId}`;
}

/**
 * The form's state as the wire shape, in the order the questions were asked.
 *
 * One conversion at the edge rather than holding `PlanDecisionAnswer[]` throughout: the
 * form indexes by decision id on every keystroke, which a map does well and an array does
 * not. Every decision is emitted, answered or not - an unanswered one is a real fact about
 * a submission, and dropping it would make a form that could not have been submitted look
 * like one that never asked. Blank text normalizes to null and a blank note is omitted, so
 * "typed nothing" and "typed and cleared it" are the same record.
 *
 * When `preferNoteWithChoice` is true (plan-decisions), text typed alongside a chosen option
 * or "Chat about it" travels in `note` (keeping `approvesFinalBundle` valid when approving
 * with a note and preserving Note replay), while text typed with no option selected travels
 * in `other` as a direct free-form answer.
 */
export function toDecisionAnswers(
  decisions: PlanDecision[],
  answers: Answers,
  options: {
    preferNoteWithChoice?: boolean;
    unifiedFreeform?: boolean;
    /** Foreman's drafted Other text per decision, to mark an answer that still matches it. */
    draftOthers?: ReadonlyMap<string, string>;
  } = {},
): PlanDecisionAnswer[] {
  const unified = options.unifiedFreeform ?? options.preferNoteWithChoice ?? false;
  const draftOthers = options.draftOthers ?? new Map<string, string>();
  return decisions.map((d) => markDraftAccepted(answerFor(d), draftOthers.get(d.id)));

  function answerFor(d: PlanDecision): PlanDecisionAnswer {
    const a = answers[d.id];
    const rawOther = a?.other?.trim() ?? "";
    const rawNote = a?.note?.trim() ?? "";
    // Moved to chat: nothing picked before the move is an answer. Any typed text travels,
    // because beside a moved question it says what is unclear.
    if (a?.chat) {
      if (options.preferNoteWithChoice && !rawNote && rawOther) {
        return { decisionId: d.id, selected: [], other: null, chat: true, note: rawOther };
      }
      return {
        decisionId: d.id,
        selected: [],
        other: rawOther ? rawOther : null,
        chat: true,
        ...(rawNote ? { note: rawNote } : {}),
      };
    }
    const selected = a?.selected ?? [];
    if (selected.length > 0 && options.preferNoteWithChoice && !rawNote && rawOther) {
      return {
        decisionId: d.id,
        selected,
        other: null,
        note: rawOther,
      };
    }
    if (selected.length === 0 && d.allowOther && unified) {
      const direct = mergeDecisionText({ other: rawOther, note: rawNote });
      return {
        decisionId: d.id,
        selected: [],
        other: direct ? direct : null,
      };
    }
    return {
      decisionId: d.id,
      selected,
      other: rawOther ? rawOther : null,
      // Present only when typed, so an answer without one keeps the shape it always had.
      ...(rawNote ? { note: rawNote } : {}),
    };
  }
}

/**
 * Provenance: the text this answer sends is still exactly Foreman's draft. Read through
 * `mergeDecisionText`, because drafted text beside a pick travels as `note`, not `other`.
 * Edited by a single character, it is the human's words, and it goes out unmarked.
 */
function markDraftAccepted(answer: PlanDecisionAnswer, drafted: string | undefined): PlanDecisionAnswer {
  if (!drafted) return answer;
  const sent = mergeDecisionText({ other: answer.other ?? "", note: answer.note ?? "" }).trim();
  return sent === drafted ? { ...answer, foremanDraftAccepted: true } : answer;
}

/**
 * The recommended opening state with Foreman's draft laid over it, decision by decision.
 *
 * A decision the draft does not mention keeps the agent's recommendation, so a draft that
 * answers one question of five changes one question of five.
 */
export function draftedAnswers(
  decisions: PlanDecision[],
  draft: readonly PlanDecisionAnswer[] | null | undefined,
): Answers {
  const answers = recommendedAnswers(decisions);
  for (const d of draft ?? []) {
    const decision = decisions.find((x) => x.id === d.decisionId);
    if (!decision) continue;
    const offered = new Set(decision.options.map((o) => o.id));
    const selected = d.selected.filter((id) => offered.has(id));
    const other = decision.allowOther ? (d.other ?? "") : "";
    // A drafted Other on a single-choice question answers on its own, as text typed with no pick does.
    const answersAlone = !decision.multiSelect && other.trim() !== "";
    answers[d.decisionId] = {
      selected: answersAlone ? [] : decision.multiSelect ? selected : selected.slice(0, 1),
      other,
    };
  }
  return answers;
}

/**
 * Whether two form states would submit the same answer.
 *
 * Compared as payloads, so two form states that would send the same answer are the same.
 */
function sameAnswers(decisions: PlanDecision[], a: Answers, b: Answers): boolean {
  const pa = toDecisionAnswers(decisions, a);
  const pb = toDecisionAnswers(decisions, b);
  return decisions.every((_, i) => {
    const x = pa[i]!;
    const y = pb[i]!;
    return (
      x.other === y.other &&
      x.note === y.note &&
      x.chat === y.chat &&
      x.selected.length === y.selected.length &&
      x.selected.every((id) => y.selected.includes(id))
    );
  });
}

/**
 * The form's opening state: each decision's `recommended` option(s) already selected.
 *
 * An untouched submit therefore returns exactly the agent's recommendation. A radio group
 * takes only its first recommended option, since it can hold one; a checkbox group takes all
 * of them. A decision with no recommendation opens empty, as before, so Submit stays gated on
 * the human choosing.
 */
export function recommendedAnswers(decisions: PlanDecision[]): Answers {
  const answers: Answers = {};
  for (const d of decisions) {
    const ids = d.options.filter((o) => o.recommended).map((o) => o.id);
    if (ids.length) answers[d.id] = { selected: d.multiSelect ? ids : ids.slice(0, 1), other: "" };
  }
  return answers;
}

/**
 * What Submit would send, as one line a person can read before pressing it.
 *
 * Needed because the form now opens preselected: without it an untouched Submit sends a
 * choice the human may never have looked at. Null when nothing is chosen yet.
 */
function selectionSummary(decisions: PlanDecision[], payload: PlanDecisionAnswer[]): string | null {
  const parts = decisions.flatMap((d, i) => {
    const a = payload[i];
    if (a?.chat) return [CHAT_ABOUT_IT];
    const labels = selectedOptions(d, a).map((o) => plainLinkText(o.label));
    const draftMark = a?.foremanDraftAccepted ? " (Foreman's draft)" : "";
    if (a?.other) labels.push(`Other: ${a.other}${a.note ? "" : draftMark}`);
    if (a?.note) labels.push(`Note: ${a.note}${draftMark}`);
    return labels.length ? [labels.join(", ")] : [];
  });
  return parts.length ? `Selected: ${parts.join(" · ")}` : null;
}

/**
 * Where Foreman's draft stands on one open form - one state, not flags compared by hand.
 *
 * - `none`: no draft has been applied; the form shows the recommendation (or nothing).
 * - `applied`: the form was filled from `draft`. `edited` records whether the human has
 *   changed anything since; the banner and its revert stay either way.
 * - `set-aside`: the human reverted, or took the form over before any draft arrived. No
 *   draft is applied to this form again.
 */
export type DraftState =
  | { kind: "none" }
  | { kind: "applied"; draft: readonly PlanDecisionAnswer[]; key: string; edited: boolean }
  | { kind: "set-aside" };

function keyOf(draft: readonly PlanDecisionAnswer[] | null | undefined): string | null {
  return draft?.length ? JSON.stringify(draft) : null;
}

/** The state a form opens in: applied when it opens with a draft, else none. */
export function openingDraftState(draft: readonly PlanDecisionAnswer[] | null | undefined): DraftState {
  const key = keyOf(draft);
  return key && draft ? { kind: "applied", draft, key, edited: false } : { kind: "none" };
}

/** A hand edit: a form with no draft yet is the human's now; an applied one is edited. */
export function draftAfterEdit(state: DraftState): DraftState {
  if (state.kind === "none") return { kind: "set-aside" };
  if (state.kind === "applied" && !state.edited) return { ...state, edited: true };
  return state;
}

/**
 * What a change in the incoming draft does to an open form, or null for nothing.
 *
 * A draft is applied only to a form nobody has touched: a new one lands, a changed one
 * replaces it, and a vanished one (the invite was withdrawn) puts the recommendation back
 * rather than leaving unlabelled Foreman answers. Once the human has edited an applied
 * draft, a change to it sets the draft aside and leaves their answers exactly as they are.
 */
export function draftOnChange(
  state: DraftState,
  incoming: readonly PlanDecisionAnswer[] | null | undefined,
): { next: DraftState; answers: "drafted" | "recommended" | "kept" } | null {
  const key = keyOf(incoming);
  if (state.kind === "set-aside") return null;
  if (state.kind === "applied" && state.key === key) return null;
  if (state.kind === "applied" && state.edited) return { next: { kind: "set-aside" }, answers: "kept" };
  if (key && incoming) return { next: { kind: "applied", draft: incoming, key, edited: false }, answers: "drafted" };
  if (state.kind === "applied") return { next: { kind: "none" }, answers: "recommended" };
  return null;
}

/**
 * Renders each decision as a radio group (choose one) or checkbox group (choose many),
 * with an optional free-text "Other". Its Submit hands up both the formatted response the
 * agent will read and the structured selections behind it, so the caller can resolve the
 * review with `action: "answer"` and the conversation can later replay the form. When
 * `onDismiss` is supplied, Dismiss resolves the whole request without submitting any
 * selections.
 */
type FreeformRole = "chat" | "context" | "direct";

interface FreeformPresentation {
  label: string;
  badge: string;
  roleClass: string;
  placeholder: string;
  hint: string;
}

function freeformPresentation(
  role: FreeformRole,
  pickedCount: number,
  hasText: boolean,
): FreeformPresentation {
  switch (role) {
    case "chat":
      return {
        label: "What to discuss in chat",
        badge: "For chat",
        roleClass: " is-chat",
        placeholder: "Note what is unclear or what you want explained (optional)…",
        hint: "Sent to the conversation so the agent knows where to start.",
      };
    case "context":
      return {
        label: "Optional context",
        badge: pickedCount > 1 ? `With ${pickedCount} choices` : "With your choice",
        roleClass: " is-context",
        placeholder: "Add constraints, tweaks, or a note for the agent (optional)…",
        hint: "Sent alongside your choice. Clear your choice to submit text alone.",
      };
    case "direct":
      return {
        label: "Your answer",
        badge: hasText ? "Answers directly" : "Answers directly or adds context",
        roleClass: hasText ? " is-direct" : "",
        placeholder: "Type your own answer directly, or pick an option above…",
        hint: hasText
          ? "Submitting text alone answers this directly - no option required."
          : "Typing here answers this on its own - no option required.",
      };
  }
}

export function DecisionForm({
  decisions,
  busy,
  onSubmit,
  onDismiss,
  /** Opening line of the response the agent receives - see `formatResponse`. */
  lead = "Plan decisions submitted:",
  /**
   * Drop the visible `<legend>`, because the caller already displays the question.
   *
   * For an `input` review the question is already above the form - as the review's title,
   * and in full as the body paragraph when the title had to be clipped - so a legend beneath
   * it says the same sentence a third time. The text still reaches assistive tech as the
   * fieldset's `aria-label` - the group needs a name whether or not one is drawn. A
   * `plan-decisions` form has several questions under one plan title and always shows them.
   */
  hideQuestions = false,
  /**
   * Namespace for the radio/checkbox `name` attributes this form emits.
   *
   * A group `name` is DOCUMENT-scoped, not component-scoped, and `ReviewModal` renders every
   * pending review of a session into one document. `request_input` hardcodes its decision id
   * as `q`, so two option-carrying `input` reviews - an abandoned ask still pending while the
   * agent asks again - would put two radio groups on screen under the same name. The browser
   * then treats them as ONE group: clicking in the second unchecks the first in the DOM,
   * while React re-renders only the card whose state changed, so the first card shows nothing
   * selected even though its state still holds a selection and its Submit stays enabled.
   *
   * Defaulted rather than required because a form rendered on its own cannot collide, and
   * because the decision id itself must stay untouched - it is echoed in the response payload.
   */
  namePrefix = "d",
  /**
   * When true (`plan-decisions` with the Direct decision answers preview on), text typed alongside
   * a selected option or "Chat about it" is emitted in `note` (keeping `approvesFinalBundle` valid
   * when approving with a note), while text typed alone with no choice selected is emitted in
   * `other` as a direct answer.
   */
  preferNoteWithChoice = false,
  /**
   * Render the legacy separate optional note textarea beneath each decision when the Direct
   * decision answers preview is off.
   */
  allowNote = false,
  /**
   * Render the unified multiline direct answer / context textarea (preview `inbox-direct-answers`).
   */
  unifiedFreeform = false,
  /**
   * Offer "Chat about it" on every question, plus "Chat about all" when there are several.
   *
   * A moved question counts as answered, so the human can submit what they know and take the
   * rest to the conversation in one go; `formatResponse` tells the agent to explain those and
   * wait rather than decide them. Off by default, like the note: a form rendered on its own
   * has no conversation to move anything into.
   */
  allowChat = false,
  foremanRecommended,
  foremanDraft,
  besideSubmit, footer, voiceLetters, voicePending, planAddress, unsure, onEdit, holdSubmit = false,
  answers: heldAnswers,
  onAnswersChange,
}: {
  decisions: PlanDecision[];
  busy: boolean;
  /**
   * Hold the Submit button, and only it, while the caller learns whether this answer can be sent as
   * it would like. The fields stay editable: a held send is a wait of milliseconds, and disabling a
   * field would drop the focus of someone already typing.
   */
  holdSubmit?: boolean;
  /**
   * `response` is the agent's tool result, `selections` the record kept beside it. Handed
   * up together, from one derivation, so the two can never describe different answers.
   */
  onSubmit: (response: string, selections: PlanDecisionAnswer[], submitId?: string, claim?: string) => void | Promise<void>;
  /** Resolve this decision request without sending any of its options as an answer. */
  onDismiss?: () => void;
  lead?: string;
  hideQuestions?: boolean;
  namePrefix?: string;
  preferNoteWithChoice?: boolean;
  allowNote?: boolean;
  unifiedFreeform?: boolean;
  allowChat?: boolean;
  /**
   * Exact decision-option keys Foreman's prose names.
   *
   * The mark is deliberately NOT gated on the sidecar being open: the pick is legible at a
   * glance, and the sidecar is opened only for the reasoning behind it. Empty unless a live
   * Foreman note names this exact form, so an unmatched recommendation marks nothing.
   */
  foremanRecommended?: ReadonlySet<string>;
  /**
   * Foreman's drafted answers, when a live Foreman note in an invited session carries them
   * for this exact form. Laid over the recommendation as the form's state - visibly, as
   * "Foreman's draft", with a revert - and never submitted by anything but Submit.
   */
  foremanDraft?: readonly PlanDecisionAnswer[] | null;
  /** A control drawn next to Submit, such as the final-bundle form's standing approval. */
  besideSubmit?: React.ReactNode;
  footer?: React.ReactNode;
  planAddress?: HintName;
  unsure?: string[];
  onEdit?: (id: string) => void;
  voiceLetters?: boolean;
  voicePending?: boolean;
  /**
   * The answers, held by the caller instead of by this mount.
   *
   * A review card passes its parked draft here so picks and typed text survive the form
   * unmounting - the modal closing, the inbox folding, the page reloading. Left out, the form
   * keeps its own state, as a standalone form with nothing to outlive has always done.
   *
   * Only the human's edits are written here. Until the first one, the form shows its opening
   * state - the recommendation, or Foreman's draft over it - derived on every render, so a
   * draft landing later never has to overwrite anything the store holds.
   */
  answers?: DecisionAnswers;
  onAnswersChange?: (change: (prev: DecisionAnswers) => DecisionAnswers) => void;
}): React.JSX.Element {
  const cardFill = useFeatureFlag(VOICE_CARD_FILL_FLAG);
  const [ownAnswers, setOwnAnswers] = useState<Answers>({});
  const held: Answers = heldAnswers ?? ownAnswers;
  // Edited here, or by another card showing the same review: the held answers are the form.
  const [touched, setTouched] = useState(false);
  const handled = touched || !isUntouched(held);
  const [draft, setDraft] = useState<DraftState>(() => {
    const opening = openingDraftState(foremanDraft);
    // Answers already held were the human's, from before a close or a reload.
    return isUntouched(held) ? opening : draftAfterEdit(opening);
  });
  // By content, so a re-render carrying the same draft is not a new one.
  const draftKey = foremanDraft?.length ? JSON.stringify(foremanDraft) : null;

  // Foreman's review takes minutes, so its draft usually lands on a form already open, and
  // an invite withdrawn takes it away again. `draftOnChange` decides what that does to the
  // form; see its rules. The answers follow from the state: an untouched form shows its
  // opening state, and a touched one keeps the held answers.
  useEffect(() => {
    const current = handled ? draftAfterEdit(draft) : draft;
    const step = draftOnChange(current, foremanDraft);
    setDraft(step ? step.next : current);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the draft's content
  }, [draftKey]);

  const activeDraft = draft.kind === "applied" ? draft.draft : null;
  const draftOthers = new Map(
    (activeDraft ?? []).flatMap((d) => (d.other?.trim() ? [[d.decisionId, d.other.trim()] as const] : [])),
  );
  const recommended = recommendedAnswers(decisions);
  const opening = activeDraft ? draftedAnswers(decisions, activeDraft) : recommended;
  const answers = handled ? held : opening;
  const draftChangesSomething =
    activeDraft != null && !sameAnswers(decisions, draftedAnswers(decisions, activeDraft), recommended);

  /** Write to whoever holds the answers, in the store's shape. */
  function store(change: (prev: Answers) => Answers): void {
    if (!onAnswersChange) {
      setOwnAnswers(change);
      return;
    }
    onAnswersChange((prev) =>
      Object.fromEntries(
        Object.entries(change(prev)).map(([id, a]) => [id, { ...a, note: a.note ?? "" }]),
      ),
    );
  }

  /**
   * The human changed something by hand. The first edit starts from what the form shows - the
   * opening state - rather than from the empty store behind it.
   */
  function edit(change: (prev: Answers) => Answers): void {
    const wasHandled = handled;
    setTouched(true);
    setDraft(draftAfterEdit);
    store((prev) => change(wasHandled || !isUntouched(prev) ? prev : opening));
  }

  /**
   * One decision's manual edit. While the form is voice-addressed (`planAddress`), an edit that
   * changes the choice is stamped `manualChoiceAt`, so a voice fill captured before it cannot
   * overwrite it.
   */
  function editDecision(id: string, changesChoice: boolean, change: (cur: Answer) => Answer): void {
    const manualChoiceAt = planAddress && changesChoice ? performance.timeOrigin + performance.now() : undefined;
    edit((prev) => {
      const answer = change(prev[id] ?? EMPTY);
      return { ...prev, [id]: manualChoiceAt === undefined ? answer : { ...answer, manualChoiceAt } };
    });
  }

  function revert(): void {
    // Only the decisions Foreman's draft touched go back to the recommendation. An answer
    // you gave to any other question is yours, and undoing Foreman must not undo it.
    const drafted = new Set((activeDraft ?? []).map((d) => d.decisionId));
    if (handled) {
      store((prev) => {
        const next = { ...prev };
        for (const id of drafted) {
          if (recommended[id]) next[id] = recommended[id];
          else delete next[id];
        }
        return next;
      });
    }
    setDraft({ kind: "set-aside" });
  }

  function get(id: string): Answer {
    return answers[id] ?? EMPTY;
  }

  function choose(d: PlanDecision, optionId: string, checked: boolean): void {
    onEdit?.(decisionField(d));
    editDecision(d.id, true, (cur) => {
      let selected: string[];
      if (!checked) {
        selected = cur.selected.filter((x) => x !== optionId);
      } else if (d.multiSelect) {
        selected = [...cur.selected, optionId];
      } else {
        selected = [optionId]; // radio: single choice replaces
      }
      return { ...cur, selected, chat: false, voice: false };
    });
  }

  /**
   * A click on a radio that was ALREADY checked clears it.
   *
   * A browser never fires `change` for that click, so a radio group on its own can only move a
   * pick, never take it back - the human who picked by mistake had to pick something else or
   * dismiss the whole ask. `wasChecked` is this render's state, read before the click lands.
   * Checkboxes toggle natively and need nothing here.
   */
  function clearOnReclick(d: PlanDecision, wasChecked: boolean, clear: () => void): void {
    if (!d.multiSelect && wasChecked) clear();
  }

  function clearChoice(id: string): void {
    // Clears selected options and Chat about it while keeping any typed text as a direct answer.
    const decision = decisions.find((d) => d.id === id);
    if (decision && onEdit) onEdit(decisionField(decision));
    editDecision(id, true, (cur) => ({ ...cur, selected: [], chat: false, voice: false }));
    // Clearing unmounts the focused Clear choice button; keep keyboard focus on this decision's
    // textarea rather than letting focus fall out of the modal and jump back to the first control.
    textareaRefs.current.get(id)?.focus();
  }

  function moveToChat(id: string, chat: boolean): void {
    // Moving replaces the picks but keeps the typed context for the conversation.
    if (onEdit) onEdit(decisionField(decisions.find(d => d.id === id)!));
    editDecision(id, true, cur => chat ? { ...cur, selected: [], chat: true, voice: false } : { ...cur, chat: false });
  }

  function setText(id: string, text: string): void {
    // Typing never changes the pick. The box is an answer of its own only when nothing is
    // picked; beside a pick, or beside "Chat about it", it is context for that choice.
    if (onEdit) onEdit(decisionField(decisions.find(d => d.id === id)!, "other"));
    editDecision(id, true, cur => ({ ...cur, other: text, note: "" }));
  }

  function setLegacyText(id: string, field: "other" | "note", text: string): void {
    if (onEdit) onEdit(decisionField(decisions.find(d => d.id === id)!, field));
    editDecision(id, field === "other", cur => ({ ...cur, [field]: text }));
  }

  const answerOptions = { preferNoteWithChoice, unifiedFreeform };
  // Built once per render and used for both the completeness test and the submit, so the
  // button's enabled state is decided over exactly the payload it would send.
  const payload = toDecisionAnswers(decisions, answers, { ...answerOptions, draftOthers });
  const complete = decisions.length > 0 && decisions.every((d, i) => isAnswered(d, payload[i]));
  const summary = selectionSummary(decisions, payload);
  const formRef = useRef<HTMLDivElement>(null);
  const textareaRefs = useRef(new Map<string, HTMLTextAreaElement>());
  const [refused, setRefused] = useState<string>();
  const missing = decisions.findIndex((d, i) => !isAnswered(d, payload[i]));
  const marked = missing >= 0 && decisions[missing]?.id === refused;
  useLayoutEffect(() => {
    const card = formRef.current?.closest<HTMLElement>("[data-voice-kind=plan]");
    const reviewId = card?.dataset.voiceId;
    if (!planAddress || !card || !reviewId) return;
    const submit = (event: Event) => {
      const detail = (event as CustomEvent<string | PlanVoiceSubmission>).detail;
      const request = typeof detail === "string" ? undefined : detail;
      const id = typeof detail === "string" ? detail : detail.submitId;
      if (!request && card.hasAttribute("data-voice-form")) return;
      if (busy) return;
      // A fill event can update the parked draft just before this event, between renders.
      const current = toDecisionAnswers(decisions, readReviewDraft(reviewId).decisions, { ...answerOptions, draftOthers });
      const firstMissing = decisions.findIndex((d, i) => !isAnswered(d, current[i]));
      if (firstMissing < 0 && decisions.length) {
        const work = onSubmit(formatResponse(decisions, current, lead), current, id, request?.claim);
        if (request) request.work = Promise.resolve(work);
      }
      else if (firstMissing >= 0) {
        setRefused(decisions[firstMissing]!.id);
        void fetch("/api/voice/form-submit/" + id + "/refuse", { method: "POST",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ missing: firstMissing + 1 }) }).catch(() => {});
      }
    };
    card.addEventListener("voice-form-submit", submit);
    return () => card.removeEventListener("voice-form-submit", submit);
  });
  const chatCount = allowChat ? payload.filter((a) => a.chat).length : 0;

  function chatAboutAll(): void {
    const all = toDecisionAnswers(
      decisions,
      Object.fromEntries(decisions.map((d) => [d.id, { ...get(d.id), chat: true }])),
      answerOptions,
    );
    onSubmit(formatResponse(decisions, all, lead), all);
  }

  const unansweredDecisions = decisions.filter((d, i) => !isAnswered(d, payload[i]!));
  const unansweredAllowOther = unansweredDecisions.length > 0 && unansweredDecisions.every((d) => d.allowOther);
  const completionWays = [
    "pick an option",
    ...(unansweredAllowOther ? ["write an answer"] : []),
    ...(allowChat ? ["move it to chat"] : []),
  ];
  const completionWaysText = completionWays.length === 1
    ? completionWays[0]
    : completionWays.length === 2
      ? `${completionWays[0]} or ${completionWays[1]}`
      : `${completionWays.slice(0, -1).join(", ")}, or ${completionWays[completionWays.length - 1]}`;
  const incompleteSubmitTip = unifiedFreeform
    ? `Answer every decision above (${completionWaysText}) first`
    : `Answer every decision above${allowChat ? ", or move it to chat," : ""} first`;

  return (
    <div className="decisions" ref={formRef}>
      {draftChangesSomething && (
        <div className="foreman-draft-banner" role="status" aria-label="Foreman's draft">
          <span className="foreman-draft-banner-title">
            <span aria-hidden>◆</span>
            Foreman&apos;s draft
          </span>
          <span>Foreman changed the preselected answers. Nothing is sent until you submit.</span>
          <Tooltip label="Restore the agent's recommendation on the questions Foreman drafted, and clear Foreman's Other text">
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={revert}>
              Revert to recommendation
            </button>
          </Tooltip>
        </div>
      )}
      {decisions.map((d, position) => (
        <fieldset
          key={d.id}
          className={planAddress && marked && position === missing ? "decision pd-missing" : "decision"}
          aria-label={hideQuestions ? plainLinkText(d.question) : undefined}
          data-voice-unsure={unsure?.some(id => id === decisionField(d) || id === decisionField(d, "other") || (!unifiedFreeform && id === decisionField(d, "note"))) || undefined}
        >
          {!hideQuestions && (
            <legend className="decision-q">
              {planAddress && <span className={`pd-ord${marked && position === missing ? " is-missing" : get(d.id).voice ? " is-voice" : ""}`}>
                {get(d.id).voice && <VoiceIcon name="mic" />}{ordinal(position + 1)}
              </span>}
              <InlineLinks text={d.question} />
            </legend>
          )}
          {d.options.map((o, index) => {
            const foremanPick = foremanRecommended?.has(decisionChoiceKey(d.id, o.id));
            const picked = get(d.id).selected.includes(o.id);
            return (
            <label
              key={o.id}
              className={`decision-option${picked ? " is-picked" : ""}${planAddress && get(d.id).voice && picked ? " pd-picked" : ""}${voicePending ? (picked ? " av-picked" : " av-dim") : ""}${foremanPick ? " decision-foreman-pick" : ""}`}
            >
              {/*
                No `Tooltip`: it repeated the detail printed below, and picking an option
                focuses the radio, so the bubble stayed up over the question until blur. The
                enclosing label already names the radio. "Chat about it" keeps its bubble.
              */}
              <input
                type={d.multiSelect ? "checkbox" : "radio"}
                name={`${namePrefix}-${d.id}`}
                checked={picked}
                onChange={(e) => choose(d, o.id, e.target.checked)}
                onClick={() =>
                  clearOnReclick(d, picked, () => choose(d, o.id, false))
                }
                disabled={busy}
              />
              {planAddress && <span className="pd-key">{optionLetter(index)}</span>}
              {voiceLetters && <span className="av-key">{optionLetter(index)}</span>}
              <span className="decision-option-body">
                <span className="decision-option-label">
                  <InlineLinks text={o.label} />
                  {o.recommended && <span className="decision-rec"> · recommended</span>}
                </span>
                {o.detail && <span className="decision-option-detail"><InlineLinks text={o.detail} /></span>}
              </span>
              {foremanPick && <ForemanPickMark />}
            </label>
            );
          })}
          {payload[position]?.foremanDraftAccepted && (
            <span className="decision-other-draft">◆ Foreman&apos;s draft</span>
          )}
          {allowChat && (
            <label className={`decision-option decision-chat${get(d.id).chat ? " is-chat" : ""}`}>
              <Tooltip label="Skip choosing for now: the agent explains this question in the conversation and waits for you">
                <input
                  type={d.multiSelect ? "checkbox" : "radio"}
                  name={`${namePrefix}-${d.id}`}
                  checked={get(d.id).chat === true}
                  aria-label={CHAT_ABOUT_IT}
                  onChange={(e) => moveToChat(d.id, e.target.checked)}
                  onClick={() => clearOnReclick(d, get(d.id).chat === true, () => moveToChat(d.id, false))}
                  disabled={busy}
                />
              </Tooltip>
              <span className="decision-option-body">
                <span className="decision-option-label">
                  <ChatGlyph />
                  {CHAT_ABOUT_IT}
                </span>
              </span>
            </label>
          )}
          {/*
            After "Chat about it", not before it: that row is one of the group's choices and
            belongs with the others, and the unified multiline textarea below answers directly
            on its own when nothing is picked or qualifies whichever choice is picked.
          */}
          {unifiedFreeform ? (
            d.allowOther && (() => {
              const cur = get(d.id);
              const text = decisionText(cur);
              const hasText = Boolean(text.trim());
              const pickedCount = cur.selected.length;
              const role: FreeformRole = cur.chat === true ? "chat" : pickedCount > 0 ? "context" : "direct";
              const hasChoice = role !== "direct";
              const answeringDirectly = role === "direct" && hasText;
              const boxId = `${namePrefix}-${position}-answer`;
              const hintId = `${namePrefix}-${position}-hint`;
              const presentation = freeformPresentation(role, pickedCount, hasText);
              const plainQuestion = plainLinkText(d.question);
              return (
                <div className="decision-freeform">
                  <div className="decision-freeform-head">
                    <label className="decision-freeform-label" htmlFor={boxId}>
                      <span>{presentation.label}</span>
                      <span className={`decision-freeform-role${presentation.roleClass}`}>{presentation.badge}</span>
                    </label>
                    {hasChoice && (
                      <Tooltip label="Clear your selection while keeping any text you typed">
                        <button
                          type="button"
                          className="decision-freeform-clear"
                          aria-label={`${pickedCount > 1 ? "Clear choices" : "Clear choice"} for ${plainQuestion}`}
                          disabled={busy}
                          onClick={() => clearChoice(d.id)}
                        >
                          {pickedCount > 1 ? "Clear choices" : "Clear choice"}
                        </button>
                      </Tooltip>
                    )}
                  </div>
                  <textarea
                    ref={(el) => {
                      if (el) textareaRefs.current.set(d.id, el);
                      else textareaRefs.current.delete(d.id);
                    }}
                    id={boxId}
                    className={`decision-other${answeringDirectly ? " is-answering" : ""}${voicePending ? (text ? " av-picked" : " av-dim") : ""}`}
                    aria-label={`${presentation.label}: ${plainQuestion}`}
                    aria-describedby={hintId}
                    placeholder={presentation.placeholder}
                    rows={3}
                    value={text}
                    onChange={(e) => setText(d.id, e.target.value)}
                    disabled={busy}
                  />
                  <p className="decision-freeform-hint" id={hintId}>{presentation.hint}</p>
                </div>
              );
            })()
          ) : (
            <>
              {d.allowOther && (
                <input
                  className={voicePending ? (get(d.id).other ? "decision-other av-picked" : "decision-other av-dim") : "decision-other"}
                  aria-label={`Other answer or context: ${plainLinkText(d.question)}`}
                  placeholder="Other answer, or add context…"
                  value={get(d.id).other}
                  onChange={(e) => setLegacyText(d.id, "other", e.target.value)}
                  disabled={busy}
                />
              )}
              {allowNote && (
                <textarea
                  className="decision-note"
                  aria-label={`Note to the agent: ${plainLinkText(d.question)}`}
                  placeholder="Optional note to the agent…"
                  rows={3}
                  value={get(d.id).note ?? ""}
                  onChange={(e) => setLegacyText(d.id, "note", e.target.value)}
                  disabled={busy}
                />
              )}
            </>
          )}
          {planAddress && marked && position === missing && <p className="pd-miss" role="alert"><VoiceIcon name="warn" />Not sent. The {spokenOrdinal(position + 1)} one has no answer yet.</p>}
        </fieldset>
      ))}
      {footer || <div className="decisions-actions">
        {onDismiss && (
          <Tooltip label="Dismiss this decision request without sending an answer">
            <button className="btn btn-ghost" disabled={busy} onClick={onDismiss}>
              Dismiss
            </button>
          </Tooltip>
        )}
        {besideSubmit}
        {/* Fork: after the slot, not before it, so Remind me later keeps its place beside
            Dismiss and the summary of what Submit sends stays on Submit's side. */}
        {summary && (
          <p className="decisions-selected" id={`${namePrefix}-selected`} aria-live="polite">
            {summary}
          </p>
        )}
        {allowChat && decisions.length > 1 && (
          <Tooltip label="Move every question to the conversation: the agent explains them and waits for you">
            <button
              className={`btn btn-chat${besideSubmit ? "" : " decisions-chat-all"}`}
              disabled={busy}
              onClick={chatAboutAll}
            >
              Chat about all
            </button>
          </Tooltip>
        )}
        <Tooltip
          label={
            !complete
              ? incompleteSubmitTip
              : chatCount
                ? "Send these answers, and ask the agent to discuss the rest in the conversation"
                : "Send these decisions back to the agent"
          }
        >
          <button
            className="btn btn-approve"
            data-dialog-default
            disabled={busy || holdSubmit || !complete}
            aria-describedby={summary ? `${namePrefix}-selected` : undefined}
            onClick={() => onSubmit(formatResponse(decisions, payload, lead), payload)}
          >
            {chatCount ? `Submit & chat (${chatCount})` : "Submit"}
          </button>
        </Tooltip>
      </div>}
      {planAddress && !onEdit && <PlanVoiceHint address={planAddress} decisions={decisions} missing={missing} unnamed={cardFill}
        answered={payload.filter((answer, i) => isAnswered(decisions[i]!, answer)).length} refused={marked} />}
    </div>
  );
}

export function ChatGlyph(): React.JSX.Element {
  return <Icon icon={MessageSquare} size="md" className="chat-glyph" />;
}
