// An injected script is an element that the browser runs, and it removes itself before the
// parser reads on, so text after it joins the text before it. The bytes are UTF-8, which never
// puts an ASCII byte inside a multibyte character, so no decoding is needed.

const DATA = 0;
const TAG_OPEN = 1;
const END_TAG_OPEN = 2;
const TAG_NAME = 3;
const BEFORE_ATTRIBUTE_NAME = 4;
const BEFORE_ATTRIBUTE_VALUE = 5;
const ATTRIBUTE_VALUE_UNQUOTED = 6;
const ATTRIBUTE_VALUE_DOUBLE_QUOTED = 7;
const ATTRIBUTE_VALUE_SINGLE_QUOTED = 8;
const MARKUP_DECLARATION_OPEN = 9;
const MARKUP_DASH = 10;
const COMMENT = 11;
const BOGUS_COMMENT = 12;
const RAWTEXT = 13;
const PLAINTEXT = 14;

type State =
  | typeof DATA
  | typeof TAG_OPEN
  | typeof END_TAG_OPEN
  | typeof TAG_NAME
  | typeof BEFORE_ATTRIBUTE_NAME
  | typeof BEFORE_ATTRIBUTE_VALUE
  | typeof ATTRIBUTE_VALUE_UNQUOTED
  | typeof ATTRIBUTE_VALUE_DOUBLE_QUOTED
  | typeof ATTRIBUTE_VALUE_SINGLE_QUOTED
  | typeof MARKUP_DECLARATION_OPEN
  | typeof MARKUP_DASH
  | typeof COMMENT
  | typeof BOGUS_COMMENT
  | typeof RAWTEXT
  | typeof PLAINTEXT;

const TAG_START = 0;
const TAG_END = 1;
const TAG_RAWTEXT_END = 2;

type TagKind = typeof TAG_START | typeof TAG_END | typeof TAG_RAWTEXT_END;

const DOC_UNDECIDED = 0;
const DOC_PROLOGUE = 1;
const DOC_READY = 2;

type DocumentPhase = typeof DOC_UNDECIDED | typeof DOC_PROLOGUE | typeof DOC_READY;

const LESS_THAN_SIGN = 0x3c;
const GREATER_THAN_SIGN = 0x3e;
const SOLIDUS = 0x2f;
const EXCLAMATION_MARK = 0x21;
const QUESTION_MARK = 0x3f;
const HYPHEN_MINUS = 0x2d;
const EQUALS_SIGN = 0x3d;
const QUOTATION_MARK = 0x22;
const APOSTROPHE = 0x27;

// With scripting on, the browser reads the content of these elements as text up to their end tag.
const RAW_TEXT = new Set([
  "script",
  "style",
  "title",
  "textarea",
  "noscript",
  "iframe",
  "xmp",
  "noembed",
  "noframes",
]);

const SVG_INTEGRATION_POINTS = new Set(["title", "desc", "foreignobject"]);
const MATH_INTEGRATION_POINTS = new Set(["mi", "mo", "mn", "ms", "mtext"]);

type ForeignEntry =
  | { readonly tagName_: "svg" | "math"; readonly html_: false }
  | { readonly tagName_: string; readonly html_: true };

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x09 || byte === 0x0c || byte === 0x0d;
}

function toAsciiLower(byte: number): number {
  return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
}

function isAsciiLetter(byte: number): boolean {
  const code = toAsciiLower(byte);

  return code >= 0x61 && code <= 0x7a;
}

export interface HtmlPosition {
  readonly toSafePoint_: (bytes: Uint8Array, start: number) => number | undefined;
  readonly read_: (bytes: Uint8Array, start: number) => void;
  readonly headCloseOffset_: () => number | undefined;
  readonly firstSafeOffset_: () => number | undefined;
}

export function trackHtml(): HtmlPosition {
  let state: State = DATA;
  let safeAt: number | undefined;
  let offset = 0;
  let tagStart = 0;
  let tagName = "";
  let tagKind: TagKind = TAG_START;
  let slashOffset: number | undefined;
  let dashes = 0;
  let rawTextEndTag = "";
  let rawTextEndMatched = 0;
  let templates = 0;
  const foreign: ForeignEntry[] = [];
  let headCloseOffset: number | undefined;
  let documentPhase: DocumentPhase = DOC_UNDECIDED;
  let firstSafeOffset: number | undefined;

  function decide(document: boolean) {
    if (documentPhase === DOC_UNDECIDED) {
      documentPhase = document ? DOC_PROLOGUE : DOC_READY;
      firstSafeOffset = document ? undefined : 0;
    }
  }

  function settle(isSafe: boolean) {
    if (isSafe && templates === 0 && foreign.length === 0 && documentPhase === DOC_READY) {
      safeAt = offset + 1;
      firstSafeOffset ??= safeAt;
    }
  }

  function onEndTag() {
    decide(false);

    if (tagName === "head" && templates === 0 && foreign.length === 0) {
      headCloseOffset ??= tagStart;
    }

    const open =
      tagKind === TAG_RAWTEXT_END
        ? -1
        : foreign.findLastIndex((element) => {
            return element.tagName_ === tagName;
          });

    if (open !== -1) {
      foreign.length = open;
    } else if (tagName === "template" && templates > 0 && foreign.at(-1)?.html_ !== false) {
      templates -= 1;
    }
  }

  function pushForeign(selfClosing: boolean) {
    if (!selfClosing && (tagName === "svg" || tagName === "math")) {
      foreign.push({ tagName_: tagName, html_: false });
    }
  }

  function onStartTag() {
    decide(tagName === "html");

    if (tagName !== "html") {
      documentPhase = DOC_READY;
    }

    const selfClosing = slashOffset === offset - 1;
    const around = foreign.at(-1);

    if (around !== undefined && !around.html_) {
      const points = around.tagName_ === "svg" ? SVG_INTEGRATION_POINTS : MATH_INTEGRATION_POINTS;

      if (!selfClosing && points.has(tagName)) {
        foreign.push({ tagName_: tagName, html_: true });
      } else {
        pushForeign(selfClosing);
      }
    } else if (tagName === "plaintext") {
      state = PLAINTEXT;
    } else if (RAW_TEXT.has(tagName)) {
      state = RAWTEXT;
      rawTextEndTag = `</${tagName}`;
      rawTextEndMatched = 0;
    } else if (tagName === "template") {
      templates += 1;
    } else {
      pushForeign(selfClosing);
    }
  }

  function emitCurrentTagToken() {
    state = DATA;

    if (tagKind === TAG_START) {
      onStartTag();
    } else {
      onEndTag();
    }

    settle(state === DATA);
  }

  function emitCurrentComment() {
    state = DATA;
    settle(true);
  }

  function startTag(byte: number, kind: TagKind) {
    state = TAG_NAME;
    tagName = String.fromCodePoint(toAsciiLower(byte));
    tagKind = kind;
  }

  const read: Record<State, (byte: number) => void> = {
    [DATA]: (byte) => {
      if (byte === LESS_THAN_SIGN) {
        state = TAG_OPEN;
        tagStart = offset;
      } else if (!isWhitespace(byte)) {
        decide(false);
      }
    },
    [TAG_OPEN]: (byte) => {
      if (isAsciiLetter(byte)) {
        startTag(byte, TAG_START);
      } else if (byte === SOLIDUS) {
        state = END_TAG_OPEN;
      } else if (byte === EXCLAMATION_MARK) {
        state = MARKUP_DECLARATION_OPEN;
      } else if (byte === QUESTION_MARK) {
        state = BOGUS_COMMENT;
      } else {
        state = DATA;
        read[DATA](byte);
      }
    },
    [END_TAG_OPEN]: (byte) => {
      if (isAsciiLetter(byte)) {
        startTag(byte, TAG_END);
      } else {
        state = byte === GREATER_THAN_SIGN ? DATA : BOGUS_COMMENT;
      }
    },
    [TAG_NAME]: (byte) => {
      if (byte === GREATER_THAN_SIGN) {
        emitCurrentTagToken();
      } else if (isWhitespace(byte) || byte === SOLIDUS) {
        state = BEFORE_ATTRIBUTE_NAME;

        if (byte === SOLIDUS) {
          slashOffset = offset;
        }
      } else {
        tagName += String.fromCodePoint(toAsciiLower(byte));
      }
    },
    [BEFORE_ATTRIBUTE_NAME]: (byte) => {
      if (byte === GREATER_THAN_SIGN) {
        emitCurrentTagToken();
      } else if (byte === EQUALS_SIGN) {
        state = BEFORE_ATTRIBUTE_VALUE;
      } else if (byte === SOLIDUS) {
        slashOffset = offset;
      }
    },
    [BEFORE_ATTRIBUTE_VALUE]: (byte) => {
      if (byte === GREATER_THAN_SIGN) {
        emitCurrentTagToken();
      } else if (byte === QUOTATION_MARK) {
        state = ATTRIBUTE_VALUE_DOUBLE_QUOTED;
      } else if (byte === APOSTROPHE) {
        state = ATTRIBUTE_VALUE_SINGLE_QUOTED;
      } else if (!isWhitespace(byte)) {
        state = ATTRIBUTE_VALUE_UNQUOTED;
      }
    },
    [ATTRIBUTE_VALUE_UNQUOTED]: (byte) => {
      if (byte === GREATER_THAN_SIGN) {
        emitCurrentTagToken();
      } else if (isWhitespace(byte)) {
        state = BEFORE_ATTRIBUTE_NAME;
      }
    },
    [ATTRIBUTE_VALUE_DOUBLE_QUOTED]: (byte) => {
      if (byte === QUOTATION_MARK) {
        state = BEFORE_ATTRIBUTE_NAME;
      }
    },
    [ATTRIBUTE_VALUE_SINGLE_QUOTED]: (byte) => {
      if (byte === APOSTROPHE) {
        state = BEFORE_ATTRIBUTE_NAME;
      }
    },
    [MARKUP_DECLARATION_OPEN]: (byte) => {
      if (byte === HYPHEN_MINUS) {
        state = MARKUP_DASH;
      } else {
        state = BOGUS_COMMENT;
        read[BOGUS_COMMENT](byte);
      }
    },
    [MARKUP_DASH]: (byte) => {
      if (byte === HYPHEN_MINUS) {
        // `<!-->` and `<!--->` close at once, as if two dashes came before the `>`.
        state = COMMENT;
        dashes = 2;
      } else {
        state = BOGUS_COMMENT;
        read[BOGUS_COMMENT](byte);
      }
    },
    [COMMENT]: (byte) => {
      if (byte === GREATER_THAN_SIGN && dashes >= 2) {
        emitCurrentComment();
      } else {
        dashes = byte === HYPHEN_MINUS ? dashes + 1 : 0;
      }
    },
    [BOGUS_COMMENT]: (byte) => {
      if (byte === GREATER_THAN_SIGN) {
        emitCurrentComment();
      }
    },
    [RAWTEXT]: (byte) => {
      if (
        rawTextEndMatched === rawTextEndTag.length &&
        (byte === GREATER_THAN_SIGN || isWhitespace(byte) || byte === SOLIDUS)
      ) {
        state = BEFORE_ATTRIBUTE_NAME;
        tagKind = TAG_RAWTEXT_END;
        read[BEFORE_ATTRIBUTE_NAME](byte);
      } else if (toAsciiLower(byte) === rawTextEndTag.codePointAt(rawTextEndMatched)) {
        rawTextEndMatched += 1;
      } else {
        rawTextEndMatched = byte === LESS_THAN_SIGN ? 1 : 0;
      }
    },
    [PLAINTEXT]: () => {
      // The browser reads everything after `<plaintext>` as text, to the end of the document.
    },
  };

  function ignoresBytesUntilLessThanSign() {
    return (
      (state === DATA && documentPhase !== DOC_UNDECIDED) ||
      (state === RAWTEXT && rawTextEndMatched === 0)
    );
  }

  function readUntil(
    bytes: Uint8Array,
    start: number,
    stopAtSafePoint: boolean
  ): number | undefined {
    if (stopAtSafePoint && safeAt === offset) {
      return start;
    }

    for (let index = start; index < bytes.length; index += 1) {
      if (ignoresBytesUntilLessThanSign()) {
        const next = bytes.indexOf(LESS_THAN_SIGN, index);
        const stop = next === -1 ? bytes.length : next;
        offset += stop - index;
        index = stop;

        if (index === bytes.length) {
          return undefined;
        }
      }

      read[state](bytes[index] ?? 0);
      offset += 1;

      if (stopAtSafePoint && safeAt === offset) {
        return index + 1;
      }
    }

    return undefined;
  }

  return {
    toSafePoint_: (bytes, start) => {
      return readUntil(bytes, start, true);
    },
    read_: (bytes, start) => {
      readUntil(bytes, start, false);
    },
    headCloseOffset_: () => {
      return headCloseOffset;
    },
    firstSafeOffset_: () => {
      return firstSafeOffset;
    },
  };
}
