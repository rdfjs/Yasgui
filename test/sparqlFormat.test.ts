import { strict as assert } from "assert";
import { describe, it } from "mocha";
import { SparqlLanguage } from "codemirror-lang-sparql";
import { formatSparql } from "../packages/sparql-editor-codemirror/src/lsp/sparqlFormat";

// Format a query, or return null when the formatter refuses it
function format(query: string): string | null {
  const changes = formatSparql(SparqlLanguage.parser.parse(query), query);
  if (!changes) return null;
  let formatted = query;
  for (const change of changes.reverse()) {
    formatted = formatted.slice(0, change.from) + change.insert + formatted.slice(change.to);
  }
  return formatted;
}

const lines = (...text: string[]) => text.join("\n");

const cases: [name: string, query: string, expected: string][] = [
  [
    "clauses, triples and property lists",
    "prefix ex: <http://ex.org/> select distinct ?s (count(*) as ?c) where{?s a ex:Foo;ex:p ?o,?o2.?o ex:q ?z} group by ?s order by desc(?c) limit 10 offset 5",
    lines(
      "PREFIX ex: <http://ex.org/>",
      "SELECT DISTINCT ?s (COUNT(*) AS ?c) WHERE {",
      "  ?s a ex:Foo ;",
      "    ex:p ?o, ?o2 .",
      "  ?o ex:q ?z",
      "}",
      "GROUP BY ?s",
      "ORDER BY DESC(?c)",
      "LIMIT 10 OFFSET 5",
    ),
  ],
  [
    "graph patterns",
    'select * where { ?s ?p ?o optional { ?s ex:q/ex:r* "x"@en } filter( ?o > 5 && !bound(?x) ) { ?a ?b ?c } union { ?d ?e ?f } bind(str(?o) as ?y) ?y ex:z "1"^^xsd:int minus { ?s a ex:Bar } }',
    lines(
      "SELECT * WHERE {",
      "  ?s ?p ?o",
      "  OPTIONAL {",
      '    ?s ex:q/ex:r* "x"@en',
      "  }",
      "  FILTER(?o > 5 && !BOUND(?x))",
      "  {",
      "    ?a ?b ?c",
      "  } UNION {",
      "    ?d ?e ?f",
      "  }",
      "  BIND(STR(?o) AS ?y)",
      '  ?y ex:z "1"^^xsd:int',
      "  MINUS {",
      "    ?s a ex:Bar",
      "  }",
      "}",
    ),
  ],
  [
    "subquery, dataset and nested groups",
    "select ?x from <http://g> where { { select ?x where { ?x ?y ?z } limit 1 } graph ?g { ?x ?p ?o } service <http://e> { ?x ?p ?o } filter not exists { ?x a ex:Foo } }",
    lines(
      "SELECT ?x",
      "FROM <http://g>",
      "WHERE {",
      "  {",
      "    SELECT ?x WHERE {",
      "      ?x ?y ?z",
      "    }",
      "    LIMIT 1",
      "  }",
      "  GRAPH ?g {",
      "    ?x ?p ?o",
      "  }",
      "  SERVICE <http://e> {",
      "    ?x ?p ?o",
      "  }",
      "  FILTER NOT EXISTS {",
      "    ?x a ex:Foo",
      "  }",
      "}",
    ),
  ],
  [
    "comments and blank lines",
    lines(
      "# Find things",
      "PREFIX ex: <http://ex.org/>",
      "",
      "",
      "SELECT * WHERE { # all of them",
      "?s a ex:Foo ; # typed",
      "   # and labelled",
      "ex:label ?l .",
      "",
      "?s ex:p ?o }",
    ),
    lines(
      "# Find things",
      "PREFIX ex: <http://ex.org/>",
      "",
      "SELECT * WHERE { # all of them",
      "  ?s a ex:Foo ; # typed",
      "    # and labelled",
      "    ex:label ?l .",
      "",
      "  ?s ex:p ?o",
      "}",
    ),
  ],
  [
    "a statement going on after a comment is indented, adjacent comments keep their level",
    lines(
      "select ?a # first",
      "?b where {",
      "?s # subject",
      "ex:p ?o, # object",
      "?o2 ; # more",
      "ex:q ?c, # last",
      "?d .",
      "filter(?a > 1 # low",
      "&& ?b)",
      "optional { ?s ?p ?o } # end",
      "# own line",
      "# another",
      "{ ?a ?b ?c } # left",
      "union { ?d ?e ?f }",
      "values ?v { 1 # one",
      "2 }",
      "}",
    ),
    lines(
      "SELECT ?a # first",
      "  ?b WHERE {",
      "  ?s # subject",
      "    ex:p ?o, # object",
      "    ?o2 ; # more",
      "    ex:q ?c, # last",
      "      ?d .",
      "  FILTER(?a > 1 # low",
      "    && ?b)",
      "  OPTIONAL {",
      "    ?s ?p ?o",
      "  } # end",
      "  # own line",
      "  # another",
      "  {",
      "    ?a ?b ?c",
      "  } # left",
      "  UNION {",
      "    ?d ?e ?f",
      "  }",
      "  VALUES ?v {",
      "    1 # one",
      "    2",
      "  }",
      "}",
    ),
  ],
  [
    "VALUES rows keep their line breaks",
    lines("select * where { values (?a ?b) { (1 2)", "(undef 4) } values ?x { ex:a ex:b } }"),
    lines(
      "SELECT * WHERE {",
      "  VALUES (?a ?b) {",
      "    (1 2)",
      "    (UNDEF 4)",
      "  }",
      "  VALUES ?x {",
      "    ex:a ex:b",
      "  }",
      "}",
    ),
  ],
  [
    "blank nodes, collections and aggregates stay on their line",
    'select (group_concat(?l; separator=", ") as ?ls) { ?s ex:p [ ex:q 1 ; ex:r ( 1 2 ) ] ; ex:l ?l }',
    lines(
      'SELECT (GROUP_CONCAT(?l; SEPARATOR=", ") AS ?ls) {',
      "  ?s ex:p [ ex:q 1 ; ex:r (1 2) ] ;",
      "    ex:l ?l",
      "}",
    ),
  ],
  [
    "construct",
    "construct { ?s ex:p ?o . ?o ex:q ?s } where { ?s ?p ?o }",
    lines("CONSTRUCT {", "  ?s ex:p ?o .", "  ?o ex:q ?s", "}", "WHERE {", "  ?s ?p ?o", "}"),
  ],
  [
    "updates",
    "prefix ex: <http://ex.org/> with <http://g> delete { ?s ?p ?o } insert { ?s ex:p 1 } where { ?s ?p ?o } ; insert data { graph <http://g> { ex:s ex:p ex:o } } ; clear graph <http://g>",
    lines(
      "PREFIX ex: <http://ex.org/>",
      "WITH <http://g>",
      "DELETE {",
      "  ?s ?p ?o",
      "}",
      "INSERT {",
      "  ?s ex:p 1",
      "}",
      "WHERE {",
      "  ?s ?p ?o",
      "} ;",
      "INSERT DATA {",
      "  GRAPH <http://g> {",
      "    ex:s ex:p ex:o",
      "  }",
      "} ;",
      "CLEAR GRAPH <http://g>",
    ),
  ],
  [
    "strings and booleans are left alone",
    "ask { ?s ex:p \"select  where\", true, '''a\n  b''' }",
    lines("ASK {", "  ?s ex:p \"select  where\", true, '''a", "  b'''", "}"),
  ],
];

describe("formatSparql", () => {
  for (const [name, query, expected] of cases) {
    it(name, () => {
      assert.equal(format(query), expected);
      // Only whitespace and letter case differ from the query
      const tokens = (text: string) => text.replace(/\s+/g, "").toLowerCase();
      assert.equal(tokens(expected), tokens(query));
      // A formatted query is left unchanged
      assert.equal(format(expected), expected);
    });
  }

  it("refuses a query with a syntax error", () => {
    assert.equal(format("SELECT * WHERE { ?s ?p }"), null);
  });
});
