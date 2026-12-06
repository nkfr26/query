import * as fc from "fast-check";

function joined(parts: fc.Arbitrary<string>, maxLength: number): fc.Arbitrary<string> {
  return fc.array(parts, { maxLength }).map((list) => {
    return list.join("");
  });
}

const text = joined(
  fc.constantFrom("a", "b", " ", "\n", "&amp;", "&lt;", "&gt;", "&quot;", "&#x27;", "é", "😀"),
  4
);

// A script whose content opens a comment and then a script tag makes the browser end it at a
// later `</script>`, so the page breaks with or without the data. Such content is left out.
const scriptContent = joined(
  fc.constantFrom("a", " ", "<", ">", "</p>", "<p>", "-->", '"', "'", "</", "x>", "</scrip"),
  5
);

const styleContent = joined(
  fc.constantFrom("a", " ", "<", ">", "</p>", "<p>", "<!--", "-->", '"', "</", "</styl"),
  5
);

const attributes = joined(
  fc.tuple(fc.constantFrom("id", "class", "title", "data-x", "href"), text).map(([name, value]) => {
    return ` ${name}="${value}"`;
  }),
  2
);

const rawText = fc.oneof(
  fc.tuple(attributes, scriptContent).map(([attrs, content]) => {
    return `<script${attrs}>${content}</script>`;
  }),
  fc.tuple(attributes, styleContent).map(([attrs, content]) => {
    return `<style${attrs}>${content}</style>`;
  })
);

export const reactBody: fc.Arbitrary<string> = fc.letrec<{ node: string; nodes: string }>((tie) => {
  return {
    node: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      text,
      fc.constantFrom("<!--$-->", "<!--/$-->", "<!--$?-->", "<!--$!-->", "<!-- -->", "<br/>"),
      fc.constantFrom('<img src="a"/>', '<input value="a"/>', "<hr/>", '<iframe src="a"></iframe>'),
      fc
        .tuple(
          fc.constantFrom("div", "p", "span", "section", "b", "button", "ul", "li", "h1", "form"),
          attributes,
          tie("nodes")
        )
        .map(([name, attrs, children]) => {
          return `<${name}${attrs}>${children}</${name}>`;
        }),
      rawText,
      fc.tuple(fc.constantFrom("title", "textarea"), text).map(([name, content]) => {
        return `<${name}>${content}</${name}>`;
      }),
      // HTML forbids noscript inside noscript, and the browser ends the outer one at the inner end tag.
      fc
        .tuple(fc.constantFrom("template", "noscript"), tie("nodes"))
        .filter(([name, children]) => {
          return name !== "noscript" || !children.includes("<noscript");
        })
        .map(([name, children]) => {
          return `<${name}>${children}</${name}>`;
        }),
      tie("nodes").map((children) => {
        return `<table><tbody><tr><td>${children}</td></tr></tbody></table>`;
      }),
      // In svg and math, HTML goes only inside the elements whose content is HTML again. Others,
      // such as div directly in svg, make the browser leave the svg.
      fc
        .tuple(fc.constantFrom("title", "desc", "foreignObject"), tie("nodes"))
        .map(([name, children]) => {
          return `<svg viewBox="0 0 1 1"><g><path d="M0"/></g><${name}>${children}</${name}><svg/></svg>`;
        }),
      fc.tuple(fc.constantFrom("mi", "mtext"), tie("nodes")).map(([name, children]) => {
        return `<math><mrow><${name}>${children}</${name}><mo>+</mo></mrow></math>`;
      })
    ),
    nodes: joined(tie("node"), 3),
  };
}).nodes;

const reactHead = joined(
  fc.oneof(
    fc.constantFrom(
      '<meta charSet="utf-8"/>',
      '<link rel="stylesheet" href="a"/>',
      '<base href="/"/>'
    ),
    text.map((content) => {
      return `<title>${content}</title>`;
    }),
    rawText,
    fc.constant('<noscript><link rel="stylesheet" href="a"/></noscript>')
  ),
  4
);

export const reactDocument: fc.Arbitrary<string> = fc
  .tuple(reactHead, reactBody)
  .map(([head, body]) => {
    return `<!DOCTYPE html><html lang="en"><head>${head}</head><body>${body}</body></html>`;
  });

export const ROOT_PREFIX = '<!DOCTYPE html><html><head></head><body><div id="root">';

export const ROOT_SUFFIX = "</div></body></html>";
