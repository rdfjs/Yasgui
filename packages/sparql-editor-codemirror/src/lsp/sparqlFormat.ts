/**
 * A lightweight SPARQL formatter for the worker-free language server (see `./localServer`).
 *
 * It reads the Lezer syntax tree of the query (grammar from `codemirror-lang-sparql`) and only
 * rewrites the whitespace between tokens and the case of keywords: one clause, graph pattern or
 * triple per line, property lists broken after `;`. Indentation is always 2 more spaces than the
 * enclosing line: inside a `{ }` block, after a `;`, and where a statement goes on after a comment.
 * Tokens are never reordered, so a query keeps its meaning.
 */
import type { SyntaxNode, Tree } from "@lezer/common";

/** A replacement of the text between two offsets of the query. */
export interface FormatChange {
  from: number;
  to: number;
  insert: string;
}

const INDENT = "  ";

// Nodes of the grammar that start on their own line
const STARTS_LINE = new Set([
  ...["BaseDecl", "PrefixDecl", "SelectClause", "ConstructQuery", "DescribeQuery", "AskQuery", "DatasetClause"],
  ...["GroupClause", "HavingClause", "OrderClause", "LimitOffsetClauses", "ValuesClause"],
  ...["GraphPatternNotTriples", "TriplesBlock", "TriplesTemplate", "QuadsNotTriples"],
  ...["Update1", "DeleteClause", "InsertClause", "UsingClause"],
]);

/** A token of the query: a leaf of the tree, or a piece of text the grammar keeps anonymous. */
interface Token {
  from: number;
  to: number;
  text: string;
  /** Node name of a leaf, the text itself for an anonymous token (`{`, `(`, `/`, `=`...) */
  name: string;
  /** The innermost node at the start of the token */
  node: SyntaxNode;
}

// Split the query into tokens. Returns null when the parser rejected part of it.
function tokenize(tree: Tree, text: string): Token[] | null {
  const tokens: Token[] = [];
  let valid = true;
  let end = 0;
  // Anonymous tokens sit in the gaps between leaves: braces and parentheses one by one, the rest by runs
  const addAnonymous = (to: number) => {
    for (const match of text.slice(end, to).matchAll(/[{}()]|[^\s{}()]+/g)) {
      const from = end + match.index;
      tokens.push({
        from,
        to: from + match[0].length,
        text: match[0],
        name: match[0],
        node: tree.resolveInner(from, 1),
      });
    }
  };
  tree.iterate({
    enter(ref) {
      if (ref.type.isError) valid = false;
      if (ref.from === ref.to || ref.node.firstChild) return;
      addAnonymous(ref.from);
      // A comment leaf includes its line break, and adjacent comments come as one leaf: one token per line
      const leaf = text.slice(ref.from, ref.to);
      for (const match of ref.name === "Comment" ? leaf.matchAll(/#.*/g) : [{ index: 0, 0: leaf }]) {
        const from = ref.from + match.index;
        const tokenText = match[0].trimEnd();
        end = from + tokenText.length;
        tokens.push({ from, to: end, text: tokenText, name: ref.name, node: ref.node });
      }
    },
  });
  addAnonymous(text.length);
  return valid ? tokens : null;
}

// Whether a token opens a clause, a graph pattern or a triples block
function startsLine(token: Token): boolean {
  for (let node: SyntaxNode | null = token.node; node && node.from === token.from; node = node.parent) {
    if (STARTS_LINE.has(node.name)) return true;
    // WHERE stays on the line of SELECT, but not after a FROM clause or a template
    const before = node.prevSibling?.name;
    if (node.name === "WhereClause" && (before === "DatasetClause" || before === "ConstructTemplate")) return true;
    if (node.name === "WHERE" && node.parent?.name === "Modify") return true;
  }
  return false;
}

// The role of a `;`: between the predicates of a triple, between update operations, or neither
// (inside a blank node `[ ]` or an aggregate, where the line goes on)
function semicolonRole(token: Token): "predicates" | "operations" | null {
  let parent = token.node.parent;
  if (parent?.name === "Update") return "operations";
  if (!parent?.name.startsWith("PropertyList")) return null;
  while (parent?.name.startsWith("PropertyList")) parent = parent.parent;
  return parent?.name.startsWith("TriplesSameSubject") ? "predicates" : null;
}

const isKeyword = (token: Token) =>
  /^[A-Z][A-Z0-9_]*$/.test(token.name) &&
  token.name !== "TRUE" &&
  token.name !== "FALSE" &&
  token.text.toUpperCase() === token.name;

/**
 * The changes that format a query, or null when it has a syntax error (formatting what the parser
 * could not read would risk changing it).
 * @param tree the complete syntax tree of `text`
 */
export function formatSparql(tree: Tree, text: string): FormatChange[] | null {
  const tokens = tokenize(tree, text);
  if (!tokens) return null;
  const changes: FormatChange[] = [];
  let end = 0; // end of the previous token
  let previous: Token | undefined;
  let code: Token | undefined; // the previous token that is not a comment
  let endsLine = false; // the previous token that is not a comment closes its line
  let continued = false; // in a property list broken after `;`, indented one more level
  // One entry per open brace: whether it is a VALUES block, which keeps the line breaks of its rows
  const dataBlocks: boolean[] = [];

  for (const token of tokens) {
    const { name } = token;
    const gap = text.slice(end, token.from);
    const lineBreaks = gap.split("\n").length - 1;
    const afterComment = previous?.name === "Comment";

    // Does the token start a new line?
    const inData = dataBlocks[dataBlocks.length - 1];
    let newLine = endsLine || afterComment;
    // A statement that goes on after a comment is indented one more level
    let broken = afterComment && !endsLine && !inData && !!code && code.name !== "}";
    if (name === "}") {
      dataBlocks.pop();
      continued = false;
      newLine = true;
      broken = false;
    } else if (name === "Comment") {
      newLine = afterComment || lineBreaks > 0; // a comment at the end of a line stays there
      broken = false;
    } else if (name === "." || name === "," || name === ";") {
      newLine = afterComment;
    } else if (startsLine(token)) {
      continued = false;
      newLine = true;
      broken = false;
    } else if (inData && lineBreaks > 0) {
      newLine = true;
    }

    // The whitespace before the token
    let space: string;
    if (!previous) {
      space = "";
    } else if (newLine) {
      // One blank line of the query is kept between two lines, except at the edges of a block
      const blank = lineBreaks > 1 && previous.name !== "{" && name !== "}";
      // One level per open brace, one after a `;`, one for a statement going on after a comment
      const level = dataBlocks.length + (continued ? 1 : 0) + (broken ? 1 : 0);
      space = (blank ? "\n\n" : "\n") + INDENT.repeat(level);
    } else if (name === "," || previous.name === "(" || name === ")") {
      space = "";
    } else if (name === "{" || name === "." || name === "Comment" || previous.name === ",") {
      space = " ";
    } else if (name === ";" && semicolonRole(token)) {
      space = " ";
    } else {
      space = gap ? " " : ""; // elsewhere tokens stay apart or joined as they were written
    }
    if (space !== gap) changes.push({ from: end, to: token.from, insert: space });
    if (isKeyword(token) && token.text !== name) changes.push({ from: token.from, to: token.to, insert: name });

    // What the token means for the next one (a comment changes nothing)
    previous = token;
    end = token.to;
    if (name === "Comment") continue;
    code = token;
    endsLine = false;
    if (name === "{") {
      dataBlocks.push(token.node.name.startsWith("InlineData"));
      continued = false;
      endsLine = true;
    } else if (name === ".") {
      continued = false;
      endsLine = true;
    } else if (name === ";") {
      const role = semicolonRole(token);
      endsLine = role !== null;
      continued = role === "predicates";
    }
  }
  if (end < text.length) changes.push({ from: end, to: text.length, insert: "" });
  return changes;
}
