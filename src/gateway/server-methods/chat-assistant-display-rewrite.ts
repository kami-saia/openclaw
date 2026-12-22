import { asOptionalRecord as transcriptEventRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  readAssistantDisplayContent,
} from "../../shared/assistant-display-content.js";
import {
  extractAssistantPhaseText,
  readAssistantTextBlocksForPhase,
} from "../../shared/chat-message-content.js";
import { appendCaptionUsage, findAssistantCaptionBlocks } from "./chat-assistant-caption.js";
import {
  sanitizeAssistantDisplayText,
  type AssistantDisplayContentBlock,
  type AssistantDisplayMediaBySource,
} from "./chat-assistant-content.js";

function mergeAssistantDisplayContent(
  modelContent: AssistantDisplayContentBlock[],
  preparedDisplayContent: AssistantDisplayContentBlock[],
  retainedCommentary: ReadonlySet<unknown>,
): AssistantDisplayContentBlock[] {
  const remainingDisplayContent = [...preparedDisplayContent];
  const content: AssistantDisplayContentBlock[] = [];
  for (const block of modelContent) {
    if (block.type !== "text" || typeof block.text !== "string" || retainedCommentary.has(block)) {
      content.push(block);
      continue;
    }
    const matchingTextIndex = remainingDisplayContent.findIndex(
      (candidate) => candidate.type === "text" && candidate.text === block.text,
    );
    if (matchingTextIndex < 0) {
      content.push(block);
      continue;
    }
    const nextTextOffset = remainingDisplayContent
      .slice(matchingTextIndex + 1)
      .findIndex((candidate) => candidate.type === "text");
    const segmentEnd =
      nextTextOffset < 0 ? remainingDisplayContent.length : matchingTextIndex + nextTextOffset + 1;
    content.push(...remainingDisplayContent.splice(0, segmentEnd));
  }
  content.push(...remainingDisplayContent);
  return content;
}

export function splitAssistantMediaText(
  text: string,
  mediaFor: (source: string) => readonly AssistantDisplayContentBlock[] | undefined,
) {
  const isUnsupportedFile = (source: string) => {
    const group = mediaFor(source);
    return (
      group !== undefined &&
      group.length > 0 &&
      group.every(
        (media) =>
          media.type === "attachment_error" &&
          transcriptEventRecord(media.attachment)?.code === "unsupported-format",
      )
    );
  };
  const kept: string[] = [];
  const parsed = splitMediaFromOutput(text);
  if (
    !parsed.segments?.some((segment) => segment.type === "media" && isUnsupportedFile(segment.url))
  ) {
    return { parsed, segments: parsed.segments, kept };
  }
  const { segments } = splitMediaFromOutput(text, {
    keepFileLink: (destination) => {
      const keep = isUnsupportedFile(destination);
      if (keep) {
        kept.push(destination);
      }
      return keep;
    },
  });
  return { parsed, segments, kept };
}

export function buildAssistantDisplayRewrite(params: {
  message: Record<string, unknown>;
  displayContent: AssistantDisplayContentBlock[];
  mediaBySource?: AssistantDisplayMediaBySource;
  responseUsageLine?: string;
  managedMediaUrls?: readonly string[];
  retainOriginalText?: true;
}): Record<string, unknown> {
  const previousDisplay = Array.isArray(params.message[ASSISTANT_DISPLAY_CONTENT_FIELD])
    ? readAssistantDisplayContent(params.message)
    : undefined;
  const previousMedia = transcriptEventRecord(params.message.openclawDelivery)?.mediaUrls;
  const managedMediaUrls = previousDisplay
    ? [...filterStringEntries(previousMedia), ...(params.managedMediaUrls ?? [])]
    : params.managedMediaUrls;
  const preparedBlocks = new Map<AssistantDisplayContentBlock, AssistantDisplayContentBlock>();
  const prepared = applyAssistantDeliveryDirectives(
    {
      ...params.message,
      content: params.displayContent.map((block) => {
        const preparedBlock = Object.assign({}, block);
        preparedBlocks.set(block, preparedBlock);
        return preparedBlock;
      }),
    },
    { managedMediaUrls },
  );
  const modelContent: AssistantDisplayContentBlock[] = Array.isArray(params.message.content)
    ? params.message.content
    : [];
  let original = previousDisplay ?? modelContent;
  if (previousDisplay && params.mediaBySource?.size) {
    // Display rewrites have no MEDIA markers. Recover final-answer slots from
    // immutable model text while leaving already prepared commentary in place.
    const phasedFinal = readAssistantTextBlocksForPhase(params.message, "final_answer");
    const finalText = phasedFinal.length
      ? phasedFinal
      : readAssistantTextBlocksForPhase(params.message);
    const previousCommentary = new Set<unknown>(
      readAssistantTextBlocksForPhase(
        { ...params.message, content: previousDisplay },
        "commentary",
      ),
    );
    let restored = false;
    original = previousDisplay.flatMap((block) => {
      if (block.type !== "text" || previousCommentary.has(block)) {
        return [block];
      }
      const replacement = restored ? [] : finalText;
      restored = true;
      return replacement;
    });
  }
  const retainedCommentary = new Set<unknown>(
    previousDisplay
      ? readAssistantTextBlocksForPhase({ ...params.message, content: original }, "commentary")
      : [],
  );
  const authoredText = extractAssistantPhaseText(params.message);
  // A row mirroring one native CLI message owns only that message; earlier
  // narration in the delivered caption is already shown by its own native rows.
  const nativeMirror = Boolean(
    readNonBlankString(transcriptEventRecord(params.message["__openclaw"])?.externalId),
  );
  // Delivery can join multiple authored blocks into one caption. Consume that
  // caption while retaining the original blocks around their selected media.
  const matchCaption = (preserveTrailingWhitespace: boolean) => {
    const caption =
      authoredText &&
      sanitizeAssistantDisplayText(
        splitMediaFromOutput(authoredText, { preserveTrailingWhitespace }).text,
      );
    return caption
      ? findAssistantCaptionBlocks({
          content: prepared.content,
          caption,
          nativeMirror,
          usageLine: params.responseUsageLine,
        })
      : { blocks: [], usage: "" };
  };
  const preparedCaption = params.mediaBySource?.size ? matchCaption(false) : undefined;
  const captions =
    preparedCaption && !preparedCaption.blocks.length
      ? matchCaption(true)
      : (preparedCaption ?? { blocks: [], usage: "" });
  const matchingCaptions = captions.blocks;
  const retainOriginalText = params.retainOriginalText || matchingCaptions.length > 0;
  // Final delivery replaces its own media while retaining prepared progress segments.
  let inCommentary = false;
  const content: AssistantDisplayContentBlock[] = [];
  const seenText = new Set<string>();
  const consumedDisplay = new Set<AssistantDisplayContentBlock>(matchingCaptions);
  let segmentUsage = "";
  for (const block of original) {
    if (block.type === "text") {
      inCommentary = retainedCommentary.has(block);
    }
    if (inCommentary || block.type === "thinking" || block.type === "toolCall") {
      content.push(block);
      continue;
    }
    if (block.type === "text" && typeof block.text === "string" && params.mediaBySource) {
      const mediaBySource = params.mediaBySource;
      const split = splitAssistantMediaText(block.text, (source) =>
        mediaBySource.get(normalizeMediaReferenceForComparison(source)),
      );
      const parsed = split.parsed;
      const segments = split.segments ?? [];
      const visibleText = sanitizeAssistantDisplayText(parsed.text);
      const hasManagedSlot = (parsed.segments ?? []).some(
        (segment) =>
          segment.type === "media" &&
          params.mediaBySource?.has(normalizeMediaReferenceForComparison(segment.url)),
      );
      const matchingText = prepared.content.filter(
        (candidate) =>
          candidate.type === "text" &&
          typeof candidate.text === "string" &&
          sanitizeAssistantDisplayText(candidate.text) === visibleText,
      );
      if (hasManagedSlot && (retainOriginalText || matchingText.length > 0 || !visibleText)) {
        // Use selected source associations, never positional guesses after normalization.
        // Aliases and duplicate directives consume one prepared group only once.
        for (const segment of segments) {
          if (segment.type === "media") {
            const group = params.mediaBySource.get(
              normalizeMediaReferenceForComparison(segment.url),
            );
            for (const sourceBlock of group ?? []) {
              const media = preparedBlocks.get(sourceBlock);
              if (media && !consumedDisplay.has(media)) {
                content.push(media);
                consumedDisplay.add(media);
              }
            }
          } else {
            const text = sanitizeAssistantDisplayText(segment.text, { preserveBoundaries: true });
            if (text) {
              const { textSignature: _textSignature, ...rest } = block;
              content.push({ ...rest, text });
              // A delivery may carry only one segment (e.g. the post-media tail).
              // Consume one matching payload per segment; status notices stay.
              const segmentText = sanitizeAssistantDisplayText(text);
              const usageSuffix = params.responseUsageLine ? `\n${params.responseUsageLine}` : "";
              for (const candidate of segmentText ? prepared.content : []) {
                if (
                  candidate.type !== "text" ||
                  typeof candidate.text !== "string" ||
                  consumedDisplay.has(candidate) ||
                  candidate.openclawStatusNotice === true
                ) {
                  continue;
                }
                const hasUsage = Boolean(usageSuffix) && candidate.text.endsWith(usageSuffix);
                const candidateText = sanitizeAssistantDisplayText(
                  hasUsage ? candidate.text.slice(0, -usageSuffix.length) : candidate.text,
                );
                if (candidateText === segmentText) {
                  consumedDisplay.add(candidate);
                  if (hasUsage) {
                    segmentUsage = usageSuffix;
                  }
                  break;
                }
              }
            }
          }
        }
        for (const source of split.kept) {
          for (const sourceBlock of mediaBySource.get(
            normalizeMediaReferenceForComparison(source),
          ) ?? []) {
            const media = preparedBlocks.get(sourceBlock);
            if (media) {
              consumedDisplay.add(media);
            }
          }
        }
        seenText.add(parsed.text);
        matchingText.forEach((candidate) => consumedDisplay.add(candidate));
        continue;
      }
    }
    if (
      block.type !== "text" ||
      typeof block.text !== "string" ||
      (!retainOriginalText &&
        !prepared.content.some(
          (candidate) => candidate.type === "text" && candidate.text === block.text,
        ))
    ) {
      continue;
    }
    const splitText = splitMediaFromOutput(block.text).text;
    if (splitText === block.text && /\bMEDIA:/iu.test(block.text)) {
      continue;
    }
    const text = sanitizeAssistantDisplayText(splitText, {
      preserveBoundaries: true,
    });
    if (text) {
      if (text === block.text) {
        content.push(block);
      } else {
        const { textSignature: _textSignature, ...rest } = block;
        content.push({ ...rest, text });
      }
      seenText.add(text);
    } else if (previousDisplay) {
      content.push({ ...block, text: "" });
    }
  }
  appendCaptionUsage(content, captions.usage || segmentUsage);
  for (const block of prepared.content) {
    if (
      block.type === "text" &&
      typeof block.text === "string" &&
      !seenText.has(block.text) &&
      !consumedDisplay.has(block)
    ) {
      content.push(block);
    }
  }
  return {
    ...prepared,
    content: params.message.content,
    [ASSISTANT_DISPLAY_CONTENT_FIELD]: mergeAssistantDisplayContent(
      content,
      prepared.content.filter((block) => !consumedDisplay.has(block)),
      retainedCommentary,
    ),
  };
}
