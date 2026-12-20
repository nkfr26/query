import { trackHtml } from "../../src/core/html-position.ts";

type Token =
  | "<html>"
  | "<head>"
  | "</head>"
  | "<div>"
  | "</div>"
  | "<script>"
  | "</script>"
  | "<template>"
  | "</template>"
  | "<svg>"
  | "</svg>"
  | "<foreignObject>"
  | "</foreignObject>"
  | "<title>"
  | "</title>"
  | "<!--"
  | "-->"
  | "<plaintext>"
  | "<!DOCTYPE html>";

interface ContextState {
  rawTag: "" | "script" | "title";
  inComment: boolean;
  inPlaintext: boolean;
  templateDepth: number;
  svgDepth: number;
  foreignHtmlDepth: number;
}

let seq: Token[] = [];
let safeNow = false;
let firstSafe: number | undefined;
let headClose: number | undefined;

function encodeAscii(str: string): Uint8Array {
  const bytes = new Uint8Array(str.length);

  for (let index = 0; index < str.length; index += 1) {
    bytes[index] = str.codePointAt(index) ?? 0;
  }

  return bytes;
}

function stepForeignTag(state: ContextState, token: Token) {
  if (token === "<title>" || token === "<foreignObject>") {
    state.foreignHtmlDepth += 1;
  } else if (token === "<svg>") {
    state.svgDepth += 1;
  } else if (token === "</svg>" && state.svgDepth > 0) {
    state.svgDepth -= 1;
    state.foreignHtmlDepth = 0;
  }
}

function stepHtmlTag(state: ContextState, token: Token) {
  if (token === "<plaintext>") {
    state.inPlaintext = true;
  } else if (token === "<script>") {
    state.rawTag = "script";
  } else if (token === "<title>") {
    state.rawTag = "title";
  } else if (token === "<template>") {
    state.templateDepth += 1;
  } else if (token === "</template>" && state.templateDepth > 0) {
    state.templateDepth -= 1;
  } else if (token === "<svg>") {
    state.svgDepth += 1;
  } else if (token === "</svg>" && state.svgDepth > 0) {
    state.svgDepth -= 1;
    state.foreignHtmlDepth = 0;
  } else if ((token === "</title>" || token === "</foreignObject>") && state.foreignHtmlDepth > 0) {
    state.foreignHtmlDepth -= 1;
  }
}

function stepTag(state: ContextState, token: Token) {
  if (token === "<!--") {
    state.inComment = true;

    return;
  }

  if (state.svgDepth > 0 && state.foreignHtmlDepth === 0) {
    stepForeignTag(state, token);
  } else {
    stepHtmlTag(state, token);
  }
}

export const feed = (token: Token) => {
  if (seq.length >= 3) {
    return;
  }

  seq = [...seq, token];
  const html = trackHtml();
  const bytes = encodeAscii(seq.join(""));
  html.read_(bytes, 0);
  safeNow = html.toSafePoint_(new Uint8Array(0), 0) !== undefined;
  firstSafe = html.firstSafeOffset_();
  headClose = html.headCloseOffset_();
};

export const neverSafeInUnsafeContext = () => {
  const state: ContextState = {
    rawTag: "",
    inComment: false,
    inPlaintext: false,
    templateDepth: 0,
    svgDepth: 0,
    foreignHtmlDepth: 0,
  };

  for (const token of seq) {
    if (state.inPlaintext) {
      continue;
    }

    if (state.inComment) {
      if (token === "-->") {
        state.inComment = false;
      }

      continue;
    }

    if (state.rawTag !== "") {
      if (
        (state.rawTag === "script" && token === "</script>") ||
        (state.rawTag === "title" && token === "</title>")
      ) {
        state.rawTag = "";
      }

      continue;
    }

    stepTag(state, token);
  }

  if (
    state.rawTag !== "" ||
    state.inComment ||
    state.inPlaintext ||
    state.templateDepth > 0 ||
    state.svgDepth > 0
  ) {
    return !safeNow;
  }

  return true;
};

export const neverSafeInDocumentPrologue = () => {
  if (
    (seq.length === 1 && seq[0] === "<html>") ||
    (seq.length === 2 && seq[0] === "<!DOCTYPE html>" && seq[1] === "<html>")
  ) {
    return !safeNow && firstSafe === undefined;
  }

  return true;
};

export const noHeadCloseInsideTemplateOrSvg = () => {
  if (
    (seq.length >= 2 && seq[0] === "<template>" && seq[1] === "</head>") ||
    (seq.length >= 2 && seq[0] === "<svg>" && seq[1] === "</head>")
  ) {
    return headClose === undefined;
  }

  return true;
};
