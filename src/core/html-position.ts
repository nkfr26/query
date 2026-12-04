// Follows where the HTML tokenizer is in a byte stream, to find the points where a `<script>`
// can go without changing what the rest of the HTML parses into. A safe point is right after the
// `>` that closes a tag, a comment, or a doctype, in text, and outside `template`, `svg`, and
// `math`. A script there never lands inside a tag or a raw text element, and never splits a text
// node, since the `>` ends a node. The bytes are UTF-8, which never puts an ASCII byte inside a
// multibyte character, so no decoding is needed.

type State =
  | "text"
  | "tagOpen"
  | "endTagOpen"
  | "tagName"
  | "attributes"
  | "beforeValue"
  | "unquoted"
  | "doubleQuoted"
  | "singleQuoted"
  | "markup"
  | "markupDash"
  | "comment"
  | "bogus"
  | "rawText";

const LT = 0x3c;
const GT = 0x3e;
const SLASH = 0x2f;
const BANG = 0x21;
const QUESTION = 0x3f;
const DASH = 0x2d;
const EQUALS = 0x3d;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;

const RAW_TEXT = new Set(["script", "style", "title", "textarea"]);

const FOREIGN = new Set(["svg", "math"]);

const LONGEST_NAME = "textarea".length;

function isSpace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x09 || byte === 0x0c || byte === 0x0d;
}

function lower(byte: number): number {
  return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
}

function isAlpha(byte: number): boolean {
  const code = lower(byte);

  return code >= 0x61 && code <= 0x7a;
}

export interface HtmlPosition {
  readonly toSafePoint: (bytes: Uint8Array, start: number) => number | undefined;
  readonly read: (bytes: Uint8Array, start: number) => void;
  readonly headCloseOffset: () => number | undefined;
}

export function trackHtml(): HtmlPosition {
  let state: State = "text";
  let safe = true;
  let offset = 0;
  let tagStart = 0;
  let name = "";
  let end = false;
  let slash = false;
  let dashes = 0;
  let rawTextEndTag = "";
  let rawTextEndMatched = 0;
  let templates = 0;
  let foreign = 0;
  let headCloseOffset: number | undefined;

  function closeEndTag() {
    if (name === "head") {
      headCloseOffset ??= tagStart;
    }

    if (name === "template" && templates > 0) {
      templates -= 1;
    }

    if (FOREIGN.has(name) && foreign > 0) {
      foreign -= 1;
    }
  }

  function closeStartTag() {
    if (RAW_TEXT.has(name) && foreign === 0) {
      state = "rawText";
      rawTextEndTag = `</${name}`;
      rawTextEndMatched = 0;
    } else if (name === "template") {
      templates += 1;
    } else if (FOREIGN.has(name) && !slash) {
      foreign += 1;
    }
  }

  function closeTag() {
    state = "text";

    if (end) {
      closeEndTag();
    } else {
      closeStartTag();
    }

    safe = state === "text" && templates === 0 && foreign === 0;
  }

  function closeMarkup() {
    state = "text";
    safe = templates === 0 && foreign === 0;
  }

  function startTag(byte: number, isEnd: boolean) {
    state = "tagName";
    name = String.fromCodePoint(lower(byte));
    end = isEnd;
    slash = false;
  }

  const read: Record<State, (byte: number) => void> = {
    text: (byte) => {
      if (byte === LT) {
        state = "tagOpen";
        tagStart = offset;
      }
    },
    tagOpen: (byte) => {
      if (isAlpha(byte)) {
        startTag(byte, false);
      } else if (byte === SLASH) {
        state = "endTagOpen";
      } else if (byte === BANG) {
        state = "markup";
      } else if (byte === QUESTION) {
        state = "bogus";
      } else {
        state = "text";
        read.text(byte);
      }
    },
    endTagOpen: (byte) => {
      if (isAlpha(byte)) {
        startTag(byte, true);
      } else {
        // `</>` is dropped, and the text around it stays one node, so it is no safe point.
        state = byte === GT ? "text" : "bogus";
      }
    },
    tagName: (byte) => {
      if (byte === GT) {
        closeTag();
      } else if (isSpace(byte) || byte === SLASH) {
        state = "attributes";
        slash = byte === SLASH;
      } else if (name.length <= LONGEST_NAME) {
        name += String.fromCodePoint(lower(byte));
      }
    },
    attributes: (byte) => {
      if (byte === GT) {
        closeTag();
      } else if (byte === EQUALS) {
        state = "beforeValue";
      }

      slash = byte === SLASH;
    },
    beforeValue: (byte) => {
      if (byte === GT) {
        closeTag();
      } else if (byte === DOUBLE_QUOTE) {
        state = "doubleQuoted";
      } else if (byte === SINGLE_QUOTE) {
        state = "singleQuoted";
      } else if (!isSpace(byte)) {
        state = "unquoted";
      }
    },
    unquoted: (byte) => {
      if (byte === GT) {
        slash = false;
        closeTag();
      } else if (isSpace(byte)) {
        state = "attributes";
      }
    },
    doubleQuoted: (byte) => {
      if (byte === DOUBLE_QUOTE) {
        state = "attributes";
      }
    },
    singleQuoted: (byte) => {
      if (byte === SINGLE_QUOTE) {
        state = "attributes";
      }
    },
    markup: (byte) => {
      if (byte === DASH) {
        state = "markupDash";
      } else {
        state = "bogus";
        read.bogus(byte);
      }
    },
    markupDash: (byte) => {
      if (byte === DASH) {
        // `<!-->` and `<!--->` close at once, as if two dashes came before the `>`.
        state = "comment";
        dashes = 2;
      } else {
        state = "bogus";
        read.bogus(byte);
      }
    },
    comment: (byte) => {
      if (byte === GT && dashes >= 2) {
        closeMarkup();
      } else {
        dashes = byte === DASH ? dashes + 1 : 0;
      }
    },
    bogus: (byte) => {
      if (byte === GT) {
        closeMarkup();
      }
    },
    rawText: (byte) => {
      if (
        rawTextEndMatched === rawTextEndTag.length &&
        (byte === GT || isSpace(byte) || byte === SLASH)
      ) {
        state = "attributes";
        end = true;
        read.attributes(byte);
      } else if (
        rawTextEndMatched < rawTextEndTag.length &&
        lower(byte) === rawTextEndTag.codePointAt(rawTextEndMatched)
      ) {
        rawTextEndMatched += 1;
      } else {
        rawTextEndMatched = byte === LT ? 1 : 0;
      }

      if (rawTextEndMatched === 1) {
        tagStart = offset;
      }
    },
  };

  function readUntil(
    bytes: Uint8Array,
    start: number,
    stopAtSafePoint: boolean
  ): number | undefined {
    if (stopAtSafePoint && safe) {
      return start;
    }

    for (let index = start; index < bytes.length; index += 1) {
      safe = false;
      read[state](bytes[index] ?? 0);
      offset += 1;

      if (stopAtSafePoint && safe) {
        return index + 1;
      }
    }

    return undefined;
  }

  return {
    toSafePoint: (bytes, start) => {
      return readUntil(bytes, start, true);
    },
    read: (bytes, start) => {
      readUntil(bytes, start, false);
    },
    headCloseOffset: () => {
      return headCloseOffset;
    },
  };
}
