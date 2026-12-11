require("source-map-support/register");
import * as puppeteer from "puppeteer";

import * as path from "path";
import * as http from "http";
import * as chai from "chai";
import { it, describe, before, beforeEach, after, afterEach } from "mocha";
const expect = chai.expect;
import SparqlEditor from "@rdfjs/sparql-editor-monaco";
import type { PartialConfig as CodeMirrorConfig } from "@rdfjs/sparql-editor-codemirror";
import { setup, destroy, closePage, getPage, wait } from "./utils";

declare var window: Window & {
  SparqlEditor: typeof SparqlEditor;
  sparqlEditor: SparqlEditor;
};

describe("SparqlEditor", function () {
  // Define global variables
  let browser: puppeteer.Browser;
  let page: puppeteer.Page;
  let server: http.Server | undefined;

  /**
   * When issuing page.keyboard.type commands, codemirror might not have processed the command
   * fully when that promise is resolved.
   * So, use our own function where we wait for codemirror to have processed all key-downs
   */
  async function type(text: string) {
    await page.keyboard.type(text);
    await page.waitForFunction(`window.sparqlEditor.getValue().indexOf("${text}") >= 0`, { timeout: 600 });
  }
  // Load the UMD bundles of Studio with the CodeMirror editor as plain scripts
  async function loadUmdPackages() {
    for (const name of ["sparql-utils", "sparql-editor-codemirror", "sparql-results", "sparql-studio"]) {
      await page.addScriptTag({ path: path.resolve(`packages/${name}/build/${name}.umd.js`) });
    }
  }
  // Open the CodeMirror demo and switch it to the worker-free built-in server
  async function openBuiltInServer() {
    await page.goto(page.url().replace("editor_results.html", "codemirror.html"));
    await page.waitForFunction(() => !!(window as any).sparqlStudio?.editor);
    await page.evaluate(() => (window as any).sparqlStudio.editor.setLanguageServer("Built-in"));
  }
  before(async function () {
    const refs = await setup(this, path.resolve("./build"));
    browser = refs.browser;
    server = refs.server;
  });

  beforeEach(async () => {
    page = await getPage(browser, "editor_results.html");
    await page.evaluate(() => localStorage.clear());
    // Wait for the Monaco editor async init to finish (editor is created in initEditor() which is not awaited in the constructor)
    await page.waitForFunction(() => !!(window as any).sparqlEditor?.editor, { timeout: 15000 });
  });

  afterEach(async () => {
    await closePage(this, page);
  });

  after(async function () {
    return destroy(browser, server);
  });

  it("get a value", async function () {
    const value = await page.evaluate(() => {
      return window.sparqlEditor.getValue();
    });
    expect(value).to.contain("SELECT");
  });

  it("loads the UMD packages as plain scripts and mounts Studio with CodeMirror", async () => {
    // A fresh same-origin document keeps localStorage available without loading the ESM app.
    await page.goto(new URL("/umd.html", page.url()).href);
    await page.setContent('<div id="studio"></div><div id="results"></div>');
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await loadUmdPackages();
    const result = await page.evaluate(async () => {
      const globals = window as any;
      const studio = new globals.SparqlStudio.SparqlStudio(document.getElementById("studio"), {
        persistenceId: null,
        editor: (parent: HTMLElement, conf: CodeMirrorConfig) =>
          new globals.SparqlEditorCodeMirror.SparqlEditor(parent, conf),
      });
      const query = "SELECT * WHERE { ?s ?p ?o } LIMIT 10";
      studio.editor.setValue(query);
      const results = new globals.SparqlResults.SparqlResults(document.getElementById("results"), {
        persistenceId: null,
      });
      const drawn = new Promise<void>((resolve) => results.once("drawn", resolve));
      results.setResponse({
        head: { vars: ["label"] },
        results: { bindings: [{ label: { type: "literal", value: "UMD result" } }] },
      });
      await drawn;
      const value = {
        query: studio.editor.getValue(),
        rendered: document.getElementById("results")!.textContent!.includes("UMD result"),
        utils: typeof globals.SparqlUtils.qlueLs.configureBackend,
      };
      studio.destroy();
      results.destroy();
      return value;
    });
    expect(result.query).to.equal("SELECT * WHERE { ?s ?p ?o } LIMIT 10");
    expect(result.rendered).to.equal(true);
    expect(result.utils).to.equal("function");
    expect(errors).to.deep.equal([]);
  });

  it("completes SPARQL in Studio when workers are blocked", async () => {
    await page.evaluateOnNewDocument(() => {
      (window as any).workerAttempts = 0;
      globalThis.Worker = new Proxy(globalThis.Worker, {
        construct() {
          (window as any).workerAttempts++;
          throw new DOMException("Workers disabled", "SecurityError");
        },
      });
    });
    // Mount Studio as a host without workers would: only the worker-free server
    await page.goto(new URL("/umd.html", page.url()).href);
    await page.setContent('<div id="studio"></div>');
    await loadUmdPackages();
    // The stylesheets keep the editor and its completion popup inside the viewport
    for (const name of ["sparql-studio", "sparql-editor-codemirror"]) {
      await page.addStyleTag({ path: path.resolve(`packages/${name}/build/${name}.css`) });
    }
    await page.evaluate(() => {
      const globals = window as any;
      globals.sparqlStudio = new globals.SparqlStudio.SparqlStudio(document.getElementById("studio"), {
        persistenceId: null,
        requestConfig: { endpoint: "/sparql" },
        editor: (parent: HTMLElement, conf: CodeMirrorConfig) =>
          new globals.SparqlEditorCodeMirror.SparqlEditor(parent, {
            ...conf,
            languageServers: [globals.SparqlEditorCodeMirror.localLanguageServer()],
          }),
      });
      globals.sparqlStudio.editor.setValue("");
      globals.sparqlStudio.editor.focus();
    });
    await page.keyboard.type("sel");
    await page
      .locator(".cm-tooltip-autocomplete li")
      .filter((el) => el.textContent === "SELECT")
      .click();
    expect(await page.evaluate(() => (window as any).sparqlStudio.editor.getValue())).to.equal("SELECT");
    expect(await page.evaluate(() => (window as any).workerAttempts)).to.equal(0);
  });

  it("CodeMirror: Enter keeps complete input instead of accepting a keyword", async () => {
    await openBuiltInServer();
    // None of these may open a popup that Enter would accept: `a`, numbers, complete keywords, IRIs,
    // prefixed names
    for (const typed of ["?s a", "LIMIT 25", "UNION", "<http://example.org/sel", "ex:sel"]) {
      await page.evaluate(() => {
        const editor = (window as any).sparqlStudio.editor;
        editor.setValue("");
        editor.focus();
      });
      await page.keyboard.type(typed);
      await wait(300); // long enough for a popup to open and become interactive
      await page.keyboard.press("Enter");
      expect(await page.evaluate(() => (window as any).sparqlStudio.editor.getValue())).to.equal(typed + "\n");
    }
  });

  it("CodeMirror: worker-free server completes the endpoint's predicates and classes", async () => {
    // Stand in for the SPARQL endpoint: answer the term listing queries, no prefix declarations
    const predicates = ["http://www.w3.org/2000/01/rdf-schema#label", "http://unknown.example/vocab/label"];
    const classes = ["http://xmlns.com/foaf/0.1/Person"];
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const query = new URL(request.url()).searchParams.get("query");
      if (!query) return void request.continue();
      const terms = query.includes("?s ?term ?o") ? predicates : query.includes("?s a ?term") ? classes : [];
      void request.respond({
        contentType: "application/sparql-results+json",
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify({ results: { bindings: terms.map((value) => ({ term: { type: "uri", value } })) } }),
      });
    });
    await openBuiltInServer();
    const editorState = () =>
      page.evaluate(() => {
        const editor = (window as any).sparqlStudio.editor;
        return {
          value: editor.getValue() as string,
          server: editor.getLanguageServers()[editor.getActiveLanguageServer()]?.label,
          keywordFallback: [editor.localCompletionCompartment.get(editor.cm.state)].flat().length > 0,
          client: !!editor.getLanguageClient(),
        };
      });
    // Click the completion with exactly this label, once the popup shows it
    const pick = async (label: string) => {
      const option = await page.waitForFunction(
        (text) =>
          Array.from(document.querySelectorAll(".cm-tooltip-autocomplete li")).find((li) => li.textContent === text),
        {},
        label,
      );
      await (option.asElement() as puppeteer.ElementHandle<Element>).click();
    };
    await page.evaluate(() => {
      const editor = (window as any).sparqlStudio.editor;
      editor.setValue("");
      editor.focus();
    });

    // Predicate position: a known namespace is shortened and its PREFIX declared
    await page.keyboard.type("SELECT * WHERE { ?s lab");
    await pick("rdfs:label");
    let state = await editorState();
    expect(state).to.deep.include({ server: "Built-in", keywordFallback: false, client: false });
    expect(state.value).to.equal(
      "PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\nSELECT * WHERE { ?s rdfs:label}",
    );
    // An IRI no prefix fits is inserted in full
    await page.keyboard.type(" ?label ; voc");
    await pick("<http://unknown.example/vocab/label>");
    // Variables come from the query, classes follow `a`
    await page.keyboard.type(" ?la");
    await pick("?label");
    await page.keyboard.type(" ; a Per");
    await pick("foaf:Person");
    state = await editorState();
    expect(state.value).to.equal(
      "PREFIX foaf: <http://xmlns.com/foaf/0.1/>\nPREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\n" +
        "SELECT * WHERE { ?s rdfs:label ?label ; <http://unknown.example/vocab/label> ?label ; a foaf:Person}",
    );
  });

  it("CodeMirror: worker-free server formats the query from the format button", async () => {
    await openBuiltInServer();
    const format = async (query: string) => {
      await page.evaluate((value) => (window as any).sparqlStudio.editor.setValue(value), query);
      await page.click(".sparql-editor_format");
      return page.evaluate(() => (window as any).sparqlStudio.editor.getValue() as string);
    };
    expect(await format("select * where{?s a ?c;?p ?o}")).to.equal("SELECT * WHERE {\n  ?s a ?c ;\n    ?p ?o\n}");
    // A query with a syntax error is left as is, and the reason is shown
    expect(await format("select * where { ?s ?p }")).to.equal("select * where { ?s ?p }");
    await page.waitForSelector(".sparql-editor-lsp-error.is-visible");
  });

  it("CodeMirror: local keyword completion follows the server's completion support", async () => {
    await page.goto(page.url().replace("editor_results.html", "codemirror.html"));
    await page.waitForFunction(() => !!(window as any).sparqlStudio?.editor);
    // Is the local completion extension currently enabled in the editor state?
    const localCompletionOn = (server: string) =>
      page.evaluate(async (label) => {
        const editor = (window as any).sparqlStudio.editor;
        await editor.setLanguageServer(label);
        return [editor.localCompletionCompartment.get(editor.cm.state)].flat().length > 0;
      }, server);
    expect(await localCompletionOn("Qlue-ls")).to.equal(false);
    expect(await localCompletionOn("Traqula")).to.equal(true);
    await page.evaluate(() => {
      const editor = (window as any).sparqlStudio.editor;
      editor.setValue("");
      editor.focus();
    });
    await page.keyboard.type("sel");
    await page
      .locator(".cm-tooltip-autocomplete li")
      .filter((el) => el.textContent === "SELECT")
      .click();
    expect(await page.evaluate(() => (window as any).sparqlStudio.editor.getValue())).to.equal("SELECT");
  });

  for (const editorName of ["Monaco", "CodeMirror"]) {
    it(`${editorName}: releases language server workers when destroyed`, async () => {
      if (editorName === "CodeMirror") {
        await page.goto(page.url().replace("editor_results.html", "codemirror.html"));
        await page.waitForFunction(() => !!(window as any).sparqlStudio?.editor);
      }
      const result = await page.evaluate(async (name) => {
        const studio = (window as any).sparqlStudio;
        const editor = name === "Monaco" ? window.sparqlEditor : studio.editor;
        await editor.setLanguageServer(0);
        const workers: Worker[] = name === "Monaco" ? [editor.lsWorker] : [...editor.lsWorkers.values()];
        let terminated = 0;
        for (const worker of workers) {
          const terminate = worker.terminate.bind(worker);
          worker.terminate = () => {
            terminated++;
            terminate();
          };
        }
        if (studio) studio.destroy();
        else editor.destroy();
        editor.destroy(); // Unmount cleanup can be called more than once.
        return {
          workers: workers.length,
          terminated,
          connected: !!editor.getLanguageClient(),
          mounted: editor.rootEl.isConnected,
        };
      }, editorName);
      expect(result.workers).to.be.greaterThan(0);
      expect(result.terminated).to.equal(result.workers);
      expect(result.connected).to.equal(false);
      expect(result.mounted).to.equal(false);
    });

    it(`${editorName}: discards a worker returned after unmount`, async () => {
      if (editorName === "CodeMirror") {
        await page.goto(page.url().replace("editor_results.html", "codemirror.html"));
        await page.waitForFunction(() => !!(window as any).sparqlStudio?.editor);
      }
      const terminated = await page.evaluate(async (name) => {
        const editor: any = name === "Monaco" ? window.sparqlEditor : (window as any).sparqlStudio.editor;
        await editor.setLanguageServer(0);
        let resolveWorker: (worker: any) => void;
        let started: () => void;
        const starting = new Promise<void>((resolve) => {
          started = resolve;
        });
        editor.config.languageServers.push({
          label: "delayed",
          worker: () => {
            started();
            return new Promise((resolve) => {
              resolveWorker = resolve;
            });
          },
        });
        const switching = editor.setLanguageServer("delayed");
        await starting;
        editor.destroy();
        let released = false;
        resolveWorker!({
          terminate() {
            released = true;
          },
        });
        await switching;
        return released;
      }, editorName);
      expect(terminated).to.equal(true);
    });
  }

  // async function waitForAutocompletionPopup(shouldNotHaveLength?: number): Promise<number | undefined> {
  //   if (shouldNotHaveLength !== undefined) {
  //     await page.waitForFunction(
  //       (n: number) => document.querySelectorAll(".suggest-widget.visible .monaco-list-row").length !== n,
  //       { timeout: 2000 },
  //       shouldNotHaveLength,
  //     );
  //   } else {
  //     await page.waitForFunction(() => document.querySelector(".suggest-widget")?.classList.contains("visible"), {
  //       timeout: 2000,
  //     });
  //     await wait(50);
  //   }
  //   return page.evaluate(() => document.querySelectorAll(".suggest-widget.visible .monaco-list-row").length);
  // }

  // async function issueAutocompletionKeyCombination() {
  //   await page.keyboard.down("Control");
  //   await page.keyboard.press("Space");
  //   await page.keyboard.up("Control");
  // }

  // Autoformatting via LSP document-format action (qlue-ls provides textDocument/formatting).
  describe("Autoformatting", function () {
    // Each test gets a fresh page (from the outer beforeEach); wait for the LSP to connect per-page.
    beforeEach(async function () {
      this.timeout(15000);
      // qlue-ls logs "initialization completed" once ready; poll until language client is live
      await page.waitForFunction(() => !!(window as any).sparqlEditor?.getLanguageClient?.(), {
        timeout: 12000,
        polling: 200,
      });
      await wait(500); // let the client settle before issuing format requests
    });
    it("With literal", async function () {
      this.timeout(10000);
      const value = await page.evaluate(async () => {
        window.sparqlEditor.setValue(
          `PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> select * {   ?a rdf:b ?c ;     rdf:d "e" ;     rdf:f rdf:g .}`,
        );
        await new Promise((r) => setTimeout(r, 400));
        await window.sparqlEditor.editor?.getAction("editor.action.formatDocument")?.run();
        await new Promise((r) => setTimeout(r, 1000));
        return window.sparqlEditor.getValue();
      });
      expect(value).to.equal(
        `PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>\nSELECT * {\n  ?a rdf:b ?c ;\n     rdf:d "e" ;\n     rdf:f rdf:g .\n}`,
      );
    });
    it("With group concat", async function () {
      this.timeout(10000);
      const value = await page.evaluate(async () => {
        window.sparqlEditor.setValue(`select (group_concat(str(?a); separator='" "') as ?b) { }`);
        await new Promise((r) => setTimeout(r, 400));
        await window.sparqlEditor.editor?.getAction("editor.action.formatDocument")?.run();
        await new Promise((r) => setTimeout(r, 1000));
        return window.sparqlEditor.getValue();
      });
      expect(value).to.equal(`SELECT (GROUP_CONCAT(STR(?a); SEPARATOR='" "') AS ?b) {}`);
    });
  });
  // Autoadd prefixes: qlue-ls automatically inserts a PREFIX declaration when a known namespace
  // prefix is typed as a SPARQL prefix reference (e.g. "foaf:").
  describe("Autoadd prefixes", function () {
    // Each test gets a fresh page; wait for the LSP AND for the backend (which carries the prefix
    // map used to add missing prefixes) to be registered: qlue-ls only adds a prefix on a change,
    // so typing before the backend is up silently does nothing.
    beforeEach(async function () {
      this.timeout(15000);
      await page.waitForFunction(
        () => !!(window as any).sparqlEditor?.getLanguageClient?.() && !!(window as any).backendReady,
        { timeout: 12000, polling: 200 },
      );
      await wait(500);
    });
    //note: this test also covers the infinite loop issue described here:
    //https://github.com/TriplyDB/YASGUI.YASQE/issues/135
    it("Should autoadd foaf prefix", async function () {
      this.timeout(10000);
      const query = `# prefix #\nPREFIX geo: <http://www.opengis.net/ont/geosparql#> select\n* where { `;
      await page.evaluate((q: string) => {
        window.sparqlEditor.setValue(q);
        window.sparqlEditor.focus();
        const m = window.sparqlEditor.editor?.getModel();
        const lastLine = m?.getLineCount() ?? 1;
        // Move to end of last line so "foaf:" is typed in SPARQL triple position
        window.sparqlEditor.editor?.setPosition({ lineNumber: lastLine, column: m?.getLineMaxColumn(lastLine) ?? 1 });
      }, query);
      await type("foaf:");
      await page.waitForFunction(
        () => window.sparqlEditor.getValue().indexOf("PREFIX foaf: <http://xmlns.com/foaf/0.1/>") >= 0,
        { polling: 10, timeout: 5000 },
      );
    });
    // // TODO: rewrite for qlue-ls - the old test relied on a custom test autocompleter that knew about
    // // "testa: <https://test.a.com/>". qlue-ls does not have this prefix built-in. To restore this
    // // test, configure a qlue-ls backend with test data that includes testa: completions.
    // it.skip("should show prefix completions after adding new prefix", async () => {
    //   await page.evaluate(() => {
    //     const query = `# prefix #\nPREFIX geo: <http://www.opengis.net/ont/geosparql#> select\n* where { ?sub `;
    //     window.sparqlEditor.setValue(query);
    //     window.sparqlEditor.focus();
    //     const m = window.sparqlEditor.editor.getModel();
    //     const lastLine = m.getLineCount();
    //     window.sparqlEditor.editor.setPosition({ lineNumber: lastLine, column: m.getLineMaxColumn(lastLine) });
    //   });
    //   await type("testa:");
    //   await page.waitForFunction(() => window.sparqlEditor.getValue().indexOf("PREFIX testa: <https://test.a.com/>") >= 0, {
    //     polling: 10,
    //   });
    //   await waitForAutocompletionPopup();
    // });
    // // TODO: rewrite for qlue-ls - path-traversal completion used the old custom testa: autocompleter.
    // // Needs a configured backend with testa: term data to work.
    // it.skip("path traversal should change the correct segment", async () => {
    //   const query = "PREFIX testa: <https://test.a.com/> select * where { ?s testa:someprop/testa:/testa:someotherprop";
    //   await page.evaluate((q: string) => {
    //     window.sparqlEditor.setValue(q);
    //     window.sparqlEditor.focus();
    //     window.sparqlEditor.editor.setPosition({ lineNumber: 1, column: q.indexOf(":/testa:someotherprop") + 1 });
    //   }, query);
    //   await issueAutocompletionKeyCombination();
    //   await waitForAutocompletionPopup();
    //   await page.keyboard.press("Enter");
    //   const newValue = await page.evaluate(() => window.sparqlEditor.getValue());
    //   expect(newValue).to.equal(
    //     "PREFIX testa: <https://test.a.com/> select * where { ?s testa:someprop/testa:0/testa:someotherprop",
    //   );
    // });
    // // TODO: rewrite for qlue-ls - same as above, needs testa: backend data.
    // it.skip("path traversal should search with the correct path segment", async () => {
    //   const query = "PREFIX testa: <https://test.a.com/> select * where { ?s testa:someprop/testa:someotherprop/testa;";
    //   await page.evaluate((q: string) => {
    //     window.sparqlEditor.setValue(q);
    //     window.sparqlEditor.focus();
    //     window.sparqlEditor.editor.setPosition({ lineNumber: 1, column: q.indexOf(";") + 1 });
    //   }, query);
    //   await issueAutocompletionKeyCombination();
    //   try {
    //     const hasAutocomplete = await waitForAutocompletionPopup();
    //     expect(hasAutocomplete).to.be.undefined("", "Expected no suggestion popup here");
    //   } catch (e) {
    //     if ((e as any).name !== "TimeoutError") throw e;
    //   }
    // });
  });

  // // Autocompleting: Monaco uses the LSP suggest widget (.suggest-widget) instead of .CodeMirror-hints.
  // // Cursor positioning uses editor.setPosition({ lineNumber, column }) (1-indexed, unlike CodeMirror's 0-indexed lines).
  // // Tests that relied on CodeMirror-internal APIs (getCompleteToken, autocompleters) or on the old LOV/custom
  // // test autocomplete data are kept as it.skip with a TODO explaining what is needed to restore them.
  // describe.skip("Autocompleting", function () {
  //   const getCompleteToken = () => {
  //     return page.evaluate(() => window.yasqe.getCompleteToken());
  //   };
  //   const getCompleteTokenAt = (character: number, line?: number) => {
  //     return page.evaluate(
  //       (at: { character: number; line?: number }) => {
  //         window.yasqe.getDoc().setCursor({ line: at.line || window.yasqe.getCursor().line, ch: at.character });
  //         return window.yasqe.getCompleteToken();
  //       },
  //       { character: character, line: line },
  //     );
  //   };
  //   it("Should only trigger get request when needed", async () => {
  //     // Setting up
  //     await page.evaluate(() => {
  //       const query = `PREFIX testa: <https://test.a.com/> select * where {?x a <htt`;
  //       (window as any).showCount = 0;
  //       (window as any).hideCount = 0;
  //       window.yasqe.setValue(query);
  //       window.yasqe.on("autocompletionShown", () => (window as any).showCount++);
  //       window.yasqe.on("autocompletionClose", () => (window as any).hideCount++);
  //       window.yasqe.focus();
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: query.length });
  //       return window.yasqe.getDoc().getCursor();
  //     });
  //     const getHideCount = () =>
  //       page.evaluate(() => {
  //         return <number>(window as any).hideCount;
  //       });
  //     const getShowCount = () =>
  //       page.evaluate(() => {
  //         return <number>(window as any).showCount;
  //       });
  //     await issueAutocompletionKeyCombination();
  //     await waitForAutocompletionPopup();
  //     expect(await getShowCount()).to.equal(1);
  //     expect(await getHideCount()).to.equal(0);
  //     await type("ps://");
  //     await wait(200);
  //     expect(await getShowCount()).to.be.lessThan(7);
  //     expect(await getHideCount()).to.equal(0);
  //   }).timeout(5000);
  //   it("Should show the same results irregardless of where the cursor is", async () => {
  //     await page.evaluate(() => {
  //       const query = `select * where { ?s <https://test.a.com/55`;
  //       window.yasqe.setValue(query);
  //       window.yasqe.focus();
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: query.length });
  //       return window.yasqe.getDoc().getCursor();
  //     });
  //     await issueAutocompletionKeyCombination();
  //     expect(await waitForAutocompletionPopup()).to.equal(11);
  //     await page.keyboard.press("Escape");
  //     await page.evaluate(() => {
  //       const query = `select * where { ?s <https://test.a.com/55`;
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: query.indexOf("/test.a") });
  //     });
  //     await issueAutocompletionKeyCombination();
  //     expect(await waitForAutocompletionPopup()).to.equal(11);
  //     await page.keyboard.press("Escape");
  //     await page.evaluate(() => {
  //       const query = `select * where { ?s <https://test.a.com/55`;
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: query.indexOf("/55") });
  //     });
  //     await issueAutocompletionKeyCombination();
  //     expect(await waitForAutocompletionPopup()).to.equal(11);

  //     await page.keyboard.press("Escape");
  //     await page.evaluate(() => {
  //       const query = `select * where { ?s <https://test.a.com/55`;
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: query.indexOf("http") });
  //     });
  //     await issueAutocompletionKeyCombination();
  //     expect(await waitForAutocompletionPopup()).to.equal(11);
  //   });
  //   it("Should work without trailing whitespace", async () => {
  //     await page.evaluate(() => {
  //       const query = "select * where { ?subject ?predicate ?s}";
  //       window.yasqe.setValue(query);
  //       window.yasqe.focus();
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: query.length - 2 });
  //       return window.yasqe.getDoc().getCursor();
  //     });
  //     await issueAutocompletionKeyCombination();
  //     await waitForAutocompletionPopup();

  //     await page.keyboard.press("Enter");
  //     const newValue = await page.evaluate(() => window.yasqe.getValue());
  //     expect(newValue).to.equal("select * where { ?subject ?predicate ?subject}");
  //   });

  //   it("Should scope to only one part of a path expression", async () => {
  //     const oneLineQuery = "PREFIX testa: <https://test.a.com/> select * where { ?subject testa:/testa:2/testa:3";

  //     await page.evaluate(() => {
  //       const oneLineQuery = "PREFIX testa: <https://test.a.com/> select * where { ?subject testa:/testa:2/testa:3";
  //       window.yasqe.setValue(oneLineQuery);
  //       window.yasqe.focus();
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: oneLineQuery.length - 1 });
  //     });
  //     let token = await getCompleteToken();
  //     expect(token.string).to.equal("testa:3");
  //     token = await getCompleteTokenAt(oneLineQuery.length - 8);
  //     expect(token.string).to.equal("testa:2");
  //     token = await getCompleteTokenAt(oneLineQuery.length - 16);
  //     expect(token.string).to.equal("testa:");

  //     //token is now in beginning of property path
  //     await issueAutocompletionKeyCombination();
  //     await waitForAutocompletionPopup();

  //     await page.keyboard.press("Enter");
  //     const newValue = await page.evaluate(() => window.yasqe.getValue());
  //     expect(newValue).to.equal(
  //       "PREFIX testa: <https://test.a.com/> select * where { ?subject testa:0/testa:2/testa:3",
  //     );
  //   });

  //   it("Should deal with infinished full iri", async () => {
  //     await page.evaluate(() => {
  //       const oneLineQuery = "select * where { ?subject <http://www.opengis.net/ont/geosparql# ?s";
  //       window.yasqe.setValue(oneLineQuery);
  //       window.yasqe.focus();
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: oneLineQuery.length - 5 });
  //     });

  //     await issueAutocompletionKeyCombination();
  //     await waitForAutocompletionPopup();

  //     await page.keyboard.press("Enter");
  //     const newValue = await page.evaluate(() => window.yasqe.getValue());
  //     expect(newValue).to.equal("select * where { ?subject <http://www.opengis.net/ont/geosparql#defaultGeometry> ?s");
  //   });

  //   it("Should autocomplete from middle of unfinished iri", async () => {
  //     await page.evaluate(() => {
  //       const oneLineQuery = "select * where { ?subject <http://www.opengis.net/ont/geosparql#";
  //       window.yasqe.setValue(oneLineQuery);
  //       window.yasqe.focus();
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: oneLineQuery.indexOf("opengis") });
  //     });

  //     await issueAutocompletionKeyCombination();
  //     await waitForAutocompletionPopup();

  //     await page.keyboard.press("Enter");
  //     const newValue = await page.evaluate(() => window.yasqe.getValue());
  //     expect(newValue).to.equal("select * where { ?subject <http://www.opengis.net/ont/geosparql#defaultGeometry>");

  //     await page.evaluate(() => {
  //       const oneLineQuery = "select * where { ?subject <http://www.opengis.net/ont/geosparql#";
  //       window.yasqe.setValue(oneLineQuery);
  //       window.yasqe.focus();
  //       window.yasqe.getDoc().setCursor({ line: 0, ch: oneLineQuery.indexOf("opengis") });
  //     });
  //     const token = await getCompleteToken();
  //     expect(token.string).to.equal("<http://www.opengis.net/ont/geosparql#");
  //   });

  //   describe("getCompleteToken", () => {
  //     it("Should expand to the end", async () => {
  //       await page.evaluate(() => {
  //         const oneLineQuery = "select * where { ?subject <http://www.opengis.net/ont/geosparql#";
  //         window.yasqe.setValue(oneLineQuery);
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor({ line: 0, ch: oneLineQuery.indexOf("opengis") });
  //       });
  //       const token = await getCompleteToken();
  //       expect(token.string).to.equal("<http://www.opengis.net/ont/geosparql#");
  //     });

  //     it("Autocompleter should show suggestion directly after function #156", async () => {
  //       await page.evaluate(() => {
  //         const oneLineQuery = "select * where { bind(";
  //         window.yasqe.setValue(oneLineQuery);
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor({ line: 0, ch: oneLineQuery.indexOf("(") + 1 });
  //       });
  //       const token = await getCompleteToken();
  //       expect(token.state.possibleCurrent).contains(
  //         "IRI_REF",
  //         `IRI_REF not found in list: "${token.state.possibleCurrent.join('", "')}"`,
  //       );
  //     });
  //     it("Autocompleter should show literal suggestion directly after function #156", async () => {
  //       await page.evaluate(() => {
  //         const oneLineQuery = 'select * where { bind("';
  //         window.yasqe.setValue(oneLineQuery);
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor({ line: 0, ch: oneLineQuery.indexOf('"') + 1 });
  //       });
  //       const token = await getCompleteToken();
  //       expect(token.state.possibleCurrent).contains(
  //         "IRI_REF",
  //         `IRI_REF not found in list: "${token.state.possibleCurrent.join('", "')}"`,
  //       );
  //     });
  //     it("Autocompleter should show correct results after closing bracket", async () => {
  //       await page.evaluate(() => {
  //         const oneLineQuery = "select * where { ?s ?p ?o }";
  //         window.yasqe.setValue(oneLineQuery);
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor({ line: 0, ch: oneLineQuery.indexOf("}") + 1 });
  //       });
  //       const token = await getCompleteToken();
  //       expect(token.state.possibleCurrent).contains(
  //         "LIMIT",
  //         `LIMIT not found in list: "${token.state.possibleCurrent.join('", "')}"`,
  //       );
  //     });
  //   });
  //   /**
  //    * This test is tricky, as it uses the LOV API in our test. I.e, if this test fails, first check whether LOV is actually up
  //    */
  //   describe("Async property autocompletion", function () {
  //     function focusOnAutocompletionPos() {
  //       return page.evaluate(() => {
  //         const query = `PREFIX geo: <http://www.opengis.net/ont/geosparql#> select * where {?x geo: ?y}`;
  //         window.yasqe.setValue(query);
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor({ line: 0, ch: query.indexOf(": ?y") + 1 });
  //         return window.yasqe.getDoc().getCursor();
  //       });
  //     }
  //     it("Async autocompletions trickle down when typing", async () => {
  //       // Set the new query, and focus on location where we want to autocomplete
  //       await page.evaluate(() => {
  //         const query = `select * where {?x <http://www.opengis.net/ont/geosparql#> ?y}`;
  //         window.yasqe.setValue(query);
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor({ line: 0, ch: query.indexOf("#> ?y") + 1 });
  //         return window.yasqe.getDoc().getCursor();
  //       });

  //       // Issue autocompletion shortcut
  //       await issueAutocompletionKeyCombination();
  //       // Wait for hint div to appear
  //       const allInitialResults = await waitForAutocompletionPopup();

  //       // Widdle the list down
  //       await type("asWK");
  //       const newResults = await waitForAutocompletionPopup(allInitialResults);
  //       expect(newResults).is.lessThan(allInitialResults || 0);
  //     });

  //     it("Should not append the string we just typed (#1479)", async function () {
  //       /**
  //        * Set the new query, and focus on location where we want to autocomplete
  //        */
  //       await focusOnAutocompletionPos();

  //       /**
  //        * Issue autocompletion shortcut
  //        */
  //       await issueAutocompletionKeyCombination();

  //       /**
  //        * Wait for hint div to appear
  //        */
  //       const allInitialResults = await waitForAutocompletionPopup();

  //       /**
  //        * Type a string to reduce autocompletion list
  //        */
  //       await type("asW");

  //       /**
  //        * Wait for the hint div to be updated to only match suggestions starting with `rcc`
  //        */
  //       const numResults = await waitForAutocompletionPopup(allInitialResults);
  //       expect(numResults).to.be.lessThan(10);
  //       /**
  //        * Select the first suggestion
  //        */
  //       await page.keyboard.press("Enter");

  //       /**
  //        * Check whether that suggestion is now correctly included in yasqe
  //        */
  //       await wait(20);
  //       const newValue = await page.evaluate(() => window.yasqe.getValue());
  //       expect(newValue.trim()).to.equal(
  //         `PREFIX geo: <http://www.opengis.net/ont/geosparql#> select * where {?x geo:asWKT ?y}`,
  //       );
  //     });
  //     it("Should only include matching strings", async function () {
  //       /**
  //        * Set the new query, and focus on location where we want to autocomplete
  //        */
  //       await focusOnAutocompletionPos();

  //       /**
  //        * Issue autocompletion shortcut
  //        */
  //       await issueAutocompletionKeyCombination();

  //       /**
  //        * Wait for hint div to appear
  //        */
  //       const allResults = await waitForAutocompletionPopup();

  //       /**
  //        * Type a string to reduce autocompletion list
  //        */
  //       await type("defau");
  //       /**
  //        * Wait for the hint div to be updated to only match suggestions starting with `rcc`
  //        */
  //       const numResults = await waitForAutocompletionPopup(allResults);
  //       await wait(20);
  //       expect(numResults).to.equal(1);
  //       /**
  //        * Select the first suggestion
  //        */
  //       await page.keyboard.press("Enter");

  //       /**
  //        * Check whether that suggestion is now correctly included in yasqe
  //        */
  //       const newValue = await page.evaluate(() => window.yasqe.getValue());
  //       expect(newValue).to.equal(
  //         "PREFIX geo: <http://www.opengis.net/ont/geosparql#> select * where {?x geo:defaultGeometry ?y}",
  //       );
  //     });
  //   });
  //   describe("Async class autocompletion", function () {
  //     function focusOnAutocompletionPos() {
  //       return page.evaluate(() => {
  //         const query = `PREFIX testb: <https://test.b.com/> select * where {?x a <htt`;
  //         window.yasqe.setValue(query);
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor({ line: 0, ch: query.length - 2 });
  //         return window.yasqe.getDoc().getCursor();
  //       });
  //     }
  //     it("Should use correct token for autocompleting classes (#1852)", async function () {
  //       /**
  //        * Set the new query, and focus on location where we want to autocomplete
  //        */
  //       await focusOnAutocompletionPos();

  //       /**
  //        * Issue autocompletion shortcut
  //        */
  //       await issueAutocompletionKeyCombination();

  //       /**
  //        * Wait for hint div to appear
  //        */
  //       const allResults = await waitForAutocompletionPopup();
  //       expect(allResults).to.equal(1000);
  //     });
  //     it("Should not open on its own", async () => {
  //       await focusOnAutocompletionPos();

  //       try {
  //         const hasAutocomplete = await page.waitForSelector(`.CodeMirror-hints`, { timeout: 200 });
  //         expect(hasAutocomplete).to.be.undefined("", "Expected codemirror hint to not be there");
  //       } catch (e) {
  //         // We expect the timeout to trigger here
  //         if ((e as any).name !== "TimeoutError") {
  //           throw e;
  //         }
  //       }
  //     });
  //     it("Should auto open when autocompleter is Async and ontype is enabled", async () => {
  //       await page.evaluate(() => {
  //         (window.yasqe.autocompleters["class-local"] as any).config.autoShow = true;
  //       });
  //       await focusOnAutocompletionPos();
  //       await page.waitForSelector(`.CodeMirror-hints`);
  //     });
  //   });
  //   describe("Async prefix autocompletion", function () {
  //     function focusOnAutocompletionPos() {
  //       return page.evaluate(() => {
  //         window.yasqe.setValue("");
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor({ line: 0, ch: 0 });
  //         return window.yasqe.getDoc().getCursor();
  //       });
  //     }

  //     it("Should autocomplete", async function () {
  //       // await inspectLive(this);
  //       /**
  //        * Set the new query, and focus on location where we want to autocomplete
  //        */
  //       await focusOnAutocompletionPos();
  //       /**
  //        * Issue autocompletion shortcut
  //        */
  //       await type("prefix t");
  //       /**
  //        * Wait for hint div to appear
  //        */
  //       const results = await waitForAutocompletionPopup();
  //       expect(results).to.equal(3);

  //       /**
  //        * Type a string to reduce autocompletion list
  //        */
  //       await type("esta");

  //       const filteredResults = await waitForAutocompletionPopup(3);
  //       expect(filteredResults).to.equal(1);
  //       /**
  //        * Select the first suggestion
  //        */
  //       await page.keyboard.press("Enter");

  //       /**
  //        * Check whether that suggestion is now correctly included in yasqe
  //        */
  //       const newValue = await page.evaluate(() => window.yasqe.getValue());
  //       expect(newValue).to.equal("prefix testa: <https://test.a.com/>");
  //     });
  //   });

  //   describe("Single line autocompletion", function () {
  //     async function executeFirstLineAutocompletion(query: string) {
  //       await page.evaluate((query) => {
  //         window.yasqe.setValue(query);
  //         window.yasqe.focus();
  //         window.yasqe.getDoc().setCursor(1, 0);
  //         return window.yasqe.getDoc().getCursor();
  //       }, query);
  //       await page.keyboard.press("End");

  //       await issueAutocompletionKeyCombination();
  //       await waitForAutocompletionPopup();
  //       await page.keyboard.press("Enter");
  //       return page.evaluate(() => window.yasqe.getValue());
  //     }

  //     it("Should autocomplete with multiple statements on one line", async function () {
  //       const query = `SELECT * WHERE {
  //         ?a <somwething.something.without.bbc.url> ?b. ?a <http
  //       }`;
  //       const autocompletedQuery = await executeFirstLineAutocompletion(query);
  //       expect(autocompletedQuery).to.contain("<http://www.opengis.net/ont/geosparql#defaultGeometry>");
  //     });

  //     it("Should autocomplete with single-line Predicate-Object lists", async function () {
  //       const query = `SELECT * WHERE {
  //         ?a <somwething.something.without.bbc.url> ?b ; <http
  //       }`;
  //       const autocompletedQuery = await executeFirstLineAutocompletion(query);
  //       expect(autocompletedQuery).to.contain("<http://www.opengis.net/ont/geosparql#defaultGeometry>");
  //     });

  //     it("Should autocomplete with single-line Object lists", async function () {
  //       const query = `SELECT * WHERE {
  //         ?a a ?b, <http
  //       }`;
  //       const autocompletedQuery = await executeFirstLineAutocompletion(query);
  //       expect(autocompletedQuery).to.contain("<https://test.b.com/0>");
  //     });
  //   });
  // });
});
