import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { mSource } from "gt-i18n";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { M } from "gt-i18n";

import {
  formatThreadLink,
  formatHostedThreadLink,
  guessThreadLinkRef,
  hostedThreadLink,
  parseThreadLinkHref,
  replaceThreadLinks,
  threadLinkCandidates,
  threadLinkLabelText,
  threadLinkRefs,
} from "./threadLinks.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import { relabelThreadLinks } from "./threadLinksCopy.ts";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

const ref = (environmentId: string, threadId = "chat-1") => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});
const v1 = (threadId: string) => ({ environmentId: null, threadId: ThreadId.make(threadId) });
const local = EnvironmentId.make("local");
const titlesIn =
  (titles: Record<string, Record<string, string>>) =>
  ({ environmentId, threadId }: ScopedThreadRef) =>
    titles[environmentId]?.[threadId];
const japanese: M = (encodedMsg, options) => {
  const english = mSource(encodedMsg, options);
  return (
    english === "Thread no longer available" ? "スレッドは利用できなくなりました" : english
  ) as typeof english;
};

describe("thread link destinations", () => {
  it("names a v1 link's thread in the message's environment, as written and then decoded", () => {
    expect(threadLinkCandidates(v1("provider%3A1"), local)).toEqual([
      ref("local", "provider%3A1"),
      ref("local", "provider:1"),
    ]);
  });

  it("opens a v2 link only in its own environment", () => {
    const there = ref("there", "a%3A1");
    expect(threadLinkCandidates(there, local)).toEqual([there, ref("there", "a:1")]);
    expect(guessThreadLinkRef(there, [ref("elsewhere", "a%3A1"), ref("elsewhere", "a:1")])).toBe(
      null,
    );
  });
});

describe("thread links", () => {
  it("takes the ids verbatim, percent escapes included", () => {
    expect(parseThreadLinkHref("t3-thread://v1/mcp:1234")).toEqual(v1("mcp:1234"));
    expect(parseThreadLinkHref("t3-thread://v1/thread:delegated-task:mcp%3A1")).toEqual(
      v1("thread:delegated-task:mcp%3A1"),
    );
    expect(parseThreadLinkHref("t3-thread://v2/env-1/thread:a/b%3A1")).toEqual(
      ref("env-1", "thread:a/b%3A1"),
    );
  });

  it("rejects other links and an empty id", () => {
    expect(parseThreadLinkHref("https://t3.codes")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v1/ ")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2/env-1")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2/env-1/")).toBeNull();
    expect(parseThreadLinkHref("t3-thread://v2//chat-1")).toBeNull();
  });

  it("titles a v2 link from its own environment and writes it with that title", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "<t3-thread://v2/there/t1> and [old](t3-thread://v2/local/t1)",
        local,
        title,
      ),
    ).toBe("[There](t3-thread://v2/there/t1) and [Here](t3-thread://v2/local/t1)");
  });

  it("reads an angle-bracketed destination as the labeled link, not an autolink", () => {
    const title = titlesIn({ local: { t1: "Here" }, there: { t1: "There" } });
    expect(
      relabelThreadLinks(
        "[old](<t3-thread://v2/there/t1>) and [older](<t3-thread://v2/local/t1>)",
        local,
        title,
      ),
    ).toBe("[There](t3-thread://v2/there/t1) and [Here](t3-thread://v2/local/t1)");
    expect(
      relabelThreadLinks("[Kept label](<t3-thread://v2/local/t1>)", local, () => undefined),
    ).toBe("Kept label");
    expect(threadLinkRefs("[a](<t3-thread://v2/there/t2>)", local)).toEqual([ref("there", "t2")]);
    for (const threadId of ["mcp:launch:qa(1)", "mcp:launch:qa)"]) {
      const thread = ref("there", threadId);
      const link = formatThreadLink(thread, "Original");
      expect(link).toBe(`[Original](<t3-thread://v2/there/${threadId}>)`);
      expect(threadLinkRefs(link, local)).toEqual([thread]);
      expect(relabelThreadLinks(link, local, () => "Renamed")).toBe(
        `[Renamed](<t3-thread://v2/there/${threadId}>)`,
      );
      expect(relabelThreadLinks(link, local, () => undefined)).toBe("Original");
    }
    for (const threadId of ["mcp:launch:qa(1)", "feature(a(b))"]) {
      const thread = ref("there", threadId);
      const unbracketed = `[Original](t3-thread://v2/there/${threadId})`;
      expect(threadLinkRefs(unbracketed, local)).toEqual([thread]);
      expect(relabelThreadLinks(unbracketed, local, () => "Renamed")).toBe(
        `[Renamed](<t3-thread://v2/there/${threadId}>)`,
      );
      expect(relabelThreadLinks(unbracketed, local, () => undefined)).toBe("Original");
    }
    expect(threadLinkRefs("[Original](t3-thread://v2/there/feature\\(test\\))", local)).toEqual([
      ref("there", "feature(test)"),
    ]);
    expect(
      relabelThreadLinks(
        "[Original](t3-thread://v2/there/feature\\(test\\))",
        local,
        () => undefined,
      ),
    ).toBe("Original");
    const unbalanced = "[Original](t3-thread://v2/there/feature(test)";
    expect(threadLinkRefs(unbalanced, local)).toEqual([]);
    expect(relabelThreadLinks(unbalanced, local, () => "Renamed")).toBe(unbalanced);
  });

  it.each(["Release", "Release [draft]"])("keeps literal thread IDs with label %j", (label) => {
    for (const [href, id] of [
      ["t3-thread://v2/there/a&amp;b", "a&amp;b"],
      ["<t3-thread://v2/there/a&amp;b>", "a&amp;b"],
      [String.raw`t3-thread://v2/there/task\(a\)`, "task(a)"],
    ] as const) {
      expect(threadLinkRefs(`[${label}](${href})`, local)).toEqual([ref("there", id)]);
    }
  });

  it.each(["Release", "Release [draft]"])("keeps titled links with label %j", (label) => {
    for (const href of ["t3-thread://v2/there/t1", "https://app.t3.codes/threads/there/t1"]) {
      const markdown = `[${label}](${href} "Title")`;
      expect(replaceThreadLinks(markdown, () => "linked")).toBe(markdown);
    }
  });

  it.each([
    String.raw`[Example](https://app.t3.codes/threads/there/t1 "say \"hi\"")`,
    String.raw`[https://app.t3.codes/threads/there/t1](https://example.com 'a \'b')`,
    "[https://app.t3.codes/threads/there/t1](t3-thread://v2/there/t2 (My Title))",
    "[https://app.t3.codes/threads/there/t1](t3-thread://v2/there/t2 (first\nsecond))",
    '[Example](https://app.t3.codes/threads/there/t1 "first\r\nsecond")',
  ])("keeps titled Markdown intact: %s", (markdown) => {
    expect(replaceThreadLinks(markdown, () => "[There](t3-thread://v2/there/t1)")).toBe(markdown);
  });

  it.each([
    ["(", ")"],
    ['"', '"'],
    ["'", "'"],
  ])("replaces bare thread URLs after a blank line in a %s...%s title", async (open, close) => {
    const [links] = await loadWithHostedApp();
    for (const blankLine of ["\r\r", "\n\n", "\n \t\n", "\r\n\r\n"]) {
      const markdown = `[x](https://example.com ${open}a${blankLine}https://app.t3.codes/threads/there/t1${close})`;
      expect(links.replaceThreadLinks(markdown, () => "[There](t3-thread://v2/there/t1)")).toBe(
        `[x](https://example.com ${open}a${blankLine}[There](t3-thread://v2/there/t1)${close})`,
      );
    }
  });

  it("turns a v2 link it cannot resolve into plain text, never the raw link", () => {
    expect(
      relabelThreadLinks(
        "<t3-thread://v2/there/t1>, <t3-thread://v2/local/t1>, [Old title](t3-thread://v2/there/t1)",
        local,
        () => undefined,
      ),
    ).toBe("Thread on another machine, Thread no longer available, Old title");
    expect(relabelThreadLinks("[Old](t3-thread://v1/t1)", local, () => undefined)).toBe(
      "[Old](t3-thread://v1/t1)",
    );
    expect(relabelThreadLinks("See <t3-thread://v1/gone>", local, () => undefined, japanese)).toBe(
      "See スレッドは利用できなくなりました",
    );
  });

  it("shows a title with square brackets as written", () => {
    const relabeled = relabelThreadLinks(
      "See <t3-thread://v2/local/t1>",
      local,
      () => "[Project] Set up API key",
    );
    const text = (node: Nodes): string =>
      "value" in node ? node.value : "children" in node ? node.children.map(text).join("") : "";
    const links: string[] = [];
    const visit = (node: Nodes) => {
      if (node.type === "link") links.push(text(node));
      else if ("children" in node) node.children.forEach(visit);
    };
    visit(unified().use(remarkParse).parse(relabeled));
    expect(links).toEqual(["[Project] Set up API key"]);
  });

  it("leaves links inside code spans and fences as written", () => {
    const markdown = [
      "Live [old](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
      "```md",
      "<t3-thread://v2/local/t1>",
      "```",
      "After <t3-thread://v2/local/t1>",
    ].join("\n");
    expect(relabelThreadLinks(markdown, local, () => "New")).toBe(
      [
        "Live [New](t3-thread://v1/t1), literal `[old](t3-thread://v1/t1)`.",
        "```md",
        "<t3-thread://v2/local/t1>",
        "```",
        "After [New](t3-thread://v2/local/t1)",
      ].join("\n"),
    );
    const nested = [
      "> > ```md",
      ">> <t3-thread://v2/local/t1>",
      ">>```",
      "> > <t3-thread://v2/local/t1>",
    ];
    expect(relabelThreadLinks(nested.join("\n"), local, () => "New")).toBe(
      [...nested.slice(0, 3), "> > [New](t3-thread://v2/local/t1)"].join("\n"),
    );
    const deepNested = "> > > > > ```\n> > > > > <t3-thread://v2/local/t1> ```";
    expect(relabelThreadLinks(deepNested, local, () => "New")).toBe(deepNested);
    const labels: Array<string | undefined> = [];
    const separated = "[Label\u2028> > example](t3-thread://v1/t1)";
    expect(replaceThreadLinks(separated, (_link, label) => void labels.push(label))).toBe(
      separated,
    );
    expect(labels).toEqual(["Label\u2028> > example"]);
    for (const escaped of ["\\``<t3-thread://v2/env-1/t1>`", "\\```<t3-thread://v2/env-1/t1>``"]) {
      expect(threadLinkRefs(escaped, local)).toEqual([]);
    }
    const indented = "    <t3-thread://v2/local/demo>\n\nSee <t3-thread://v2/local/prose>";
    expect(threadLinkRefs(indented, local)).toEqual([ref("local", "prose")]);
    expect(relabelThreadLinks(indented, local, () => "New")).toBe(
      "    <t3-thread://v2/local/demo>\n\nSee [New](t3-thread://v2/local/prose)",
    );
    expect(relabelThreadLinks("\t<t3-thread://v2/local/demo>", local, () => "New")).toBe(
      "\t<t3-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks(">     <t3-thread://v2/local/demo>", local, () => "New")).toBe(
      ">     <t3-thread://v2/local/demo>",
    );
    expect(relabelThreadLinks("Intro\n    <t3-thread://v2/local/prose>", local, () => "New")).toBe(
      "Intro\n    [New](t3-thread://v2/local/prose)",
    );
    for (const eol of ["\n", "\r\n", "\r"]) {
      const unclosed = `Open \`tick${eol}${eol}See <t3-thread://v2/local/t1> \``;
      expect(threadLinkRefs(unclosed, local)).toEqual([ref("local", "t1")]);
      const closed = `Open \`tick${eol}See <t3-thread://v2/local/t1> \``;
      expect(threadLinkRefs(closed, local)).toEqual([]);
    }
    // Code spans and autolinks bind tighter than link brackets.
    for (const literal of [
      "See [label `](t3-thread://v2/local/t1)`",
      "[see <https://example.com/a](t3-thread://v2/local/t1)>",
    ]) {
      expect(relabelThreadLinks(literal, local, () => "New")).toBe(literal);
    }
    expect(
      relabelThreadLinks(
        "Note [x `a](b)` see <t3-thread://v2/local/t1> in `src/app.ts`",
        local,
        () => "New",
      ),
    ).toBe("Note [x `a](b)` see [New](t3-thread://v2/local/t1) in `src/app.ts`");
  });

  it("reads fences next to lists as Markdown does", () => {
    const link = (id: string) => `<t3-thread://v2/local/${id}>`;
    const refs = (lines: string[]) =>
      threadLinkRefs(lines.join("\n"), local).map(({ threadId }) => threadId);
    expect(refs(["- See " + link("item"), "```", link("code"), "```", link("after")])).toEqual([
      "item",
      "after",
    ]);
    // A list item's own fence ends with the item, so the next column-one fence opens new code.
    expect(refs(["- ```", "  " + link("code"), link("prose"), "```", link("late")])).toEqual([
      "prose",
    ]);
    // An HTML block runs to the next blank line and takes the first fence marker with it.
    expect(refs(["<div>", "```", "</div>", "", "- " + link("item"), "```", link("code")])).toEqual([
      "item",
    ]);
  });

  it("lists the threads a message's links can name, outside code", () => {
    expect(
      threadLinkRefs(
        "<t3-thread://v2/there/t1> [a](t3-thread://v1/t%3A2) `<t3-thread://v2/code/t3>`",
        local,
      ),
    ).toEqual([ref("there", "t1"), ref("local", "t%3A2"), ref("local", "t:2")]);
  });

  it("lists a message's thread links on runtimes whose matchAll omits named groups, such as Hermes", () => {
    const matchAll = String.prototype.matchAll;
    using _hermes = vi.spyOn(String.prototype, "matchAll").mockImplementation(function (
      this: string,
      regexp: RegExp,
    ) {
      return matchAll.call(this, regexp).map((match) => {
        delete match.groups;
        return match;
      });
    });
    expect(threadLinkRefs("<t3-thread://v2/local/t1> [a](t3-thread://v2/there/t2)", local)).toEqual(
      [ref("local", "t1"), ref("there", "t2")],
    );
  });

  it("keeps a title's backslashes and markup characters as written", () => {
    const title = String.raw`C:\*draft [x] snake\_case *em* C:\draft*notes*&copy;[x]`;
    const link = String.raw`[C:&#92;&#42;draft \[x\] snake\\\_case \*em\* C:&#92;draft&#42;notes&#42;&#38;copy;&#91;x&#93;](t3-thread://v2/there/t1)`;
    expect(formatThreadLink(ref("there", "t1"), title)).toBe(link);
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
    expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
    expect(relabelThreadLinks("<t3-thread://v2/there/t1>", local, () => title)).toBe(link);
    expect(relabelThreadLinks(link, local, () => title)).toBe(link);
  });

  it("keeps a title's pipes and dollar signs literal in a table cell with math on", () => {
    const title = "Audit | Fix $x + 1$ bug";
    const link = formatThreadLink(ref("there", "t1"), title);
    const table = parseMarkdownWithMath(`| Thread | Status |\n| --- | --- |\n| ${link} | done |`);
    expect(table.children[0]).toMatchObject({
      type: "table",
      children: [
        {},
        {
          children: [
            { children: [{ type: "link", children: [{ type: "text", value: title }] }] },
            { children: [{ type: "text", value: "done" }] },
          ],
        },
      ],
    });
    expect(threadLinkLabelText(link.slice(1, link.indexOf("](")))).toBe(title);
  });

  it("keeps a link whose title ends a drive path with a backslash", () => {
    for (const title of ["C:\\draft\\", "C:\\", "C:\\*draft\\"]) {
      const link = relabelThreadLinks("<t3-thread://v2/there/t1>", local, () => title);
      expect(threadLinkRefs(link, local)).toEqual([ref("there", "t1")]);
      expect(threadLinkLabelText(link.slice(1, link.lastIndexOf("](")))).toBe(title);
    }
  });

  it("escapes a written label once when it stands in for the title", () => {
    const written = String.raw`[\*draft\* \[Data\] back\\slash](t3-thread://v2/there/t1)`;
    expect(relabelThreadLinks(written, local, (_ref, label) => label)).toBe(written);
    expect(relabelThreadLinks(written, local, () => "")).toBe(written);
  });

  it("reads a written label as the text it shows when it stands in for the title", () => {
    const title = (_ref: ScopedThreadRef, label: string | undefined) => label;
    expect(
      relabelThreadLinks("[R&amp;D *notes* `v2`](t3-thread://v2/there/t1)", local, title),
    ).toBe("[R\\&D notes v2](t3-thread://v2/there/t1)");
    expect(relabelThreadLinks("[# Plan](t3-thread://v2/there/t1)", local, title)).toBe(
      "[# Plan](t3-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[first\\\nsecond](t3-thread://v2/there/t1)", local, title)).toBe(
      "[first second](t3-thread://v2/there/t1)",
    );
    expect(relabelThreadLinks("[![Logo](logo.png)](t3-thread://v2/there/t1)", local, title)).toBe(
      "[Logo](t3-thread://v2/there/t1)",
    );
  });

  it("writes a titleless autolink that opens that exact thread", () => {
    const link = formatThreadLink(ref("env-1", "thread:delegated-task:mcp%3A1"));
    expect(link).toBe("<t3-thread://v2/env-1/thread:delegated-task:mcp%3A1>");
    expect(parseThreadLinkHref(link.slice(1, -1))).toEqual(
      ref("env-1", "thread:delegated-task:mcp%3A1"),
    );
  });
});

async function loadWithHostedApp() {
  vi.resetModules();
  vi.doMock("./connectAuth.ts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./connectAuth.ts")>()),
    DEFAULT_HOSTED_APP_URL: "https://app.t3.codes",
  }));
  try {
    return [await import("./threadLinks.ts"), await import("./threadLinksCopy.ts")] as const;
  } finally {
    vi.doUnmock("./connectAuth.ts");
    vi.resetModules();
  }
}

describe("hosted thread links", () => {
  it("reads either thread route on an app origin, and nothing else there", () => {
    const origins = ["https://t3.example.com:8443"];
    const thread = { environmentId: "env-1", threadId: "thread-1", hosted: true };
    for (const path of ["/threads/env-1/thread-1", "/env-1/thread-1"]) {
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`, origins)).toEqual(thread);
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`)).toBeNull();
      expect(parseThreadLinkHref(`https://t3.example.com:9443${path}`, origins)).toBeNull();
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}?x=1`, origins)).toBeNull();
    }
    for (const path of ["/api/environment", "/settings/about", "/draft/draft-1", "/a/b/c"]) {
      expect(parseThreadLinkHref(`https://t3.example.com:8443${path}`, origins)).toBeNull();
    }
  });

  let links: typeof import("./threadLinks.ts");
  let copy: typeof import("./threadLinksCopy.ts");

  beforeAll(async () => {
    [links, copy] = await loadWithHostedApp();
  });

  describe("when a build has a hosted app", () => {
    it("reads only a bare thread path on the hosted app", () => {
      expect(links.parseThreadLinkHref("https://app.t3.codes/threads/env.1/task.foo")).toEqual({
        ...ref("env.1", "task.foo"),
        hosted: true,
      });
      for (const href of [
        "https://app.t3.codes/threads/local/task.",
        "https://app.t3.codes/threads/env-1/thread-1?prompt=go",
        "https://app.t3.codes/threads/env-1/thread-1/extra",
        "https://app.t3.codes/threads/env-1",
        "https://app.t3.codes/env-1/thread-1",
        "https://other.example/threads/env-1/thread-1",
      ]) {
        expect(links.parseThreadLinkHref(href)).toBeNull();
      }
    });

    it("reads literal percent escapes in hosted IDs", () => {
      const literal = ref("local", "task%3A1");
      const literalUrl = links.hostedThreadLink(literal);
      expect(literalUrl).toBe("https://app.t3.codes/threads/local/task%253A1");
      expect(links.threadLinkCandidates(links.parseThreadLinkHref(literalUrl)!, local)).toEqual([
        literal,
      ]);
      expect(links.threadLinkRefs(literalUrl, local)).toEqual([literal]);
      expect(
        copy.relabelThreadLinks(literalUrl, local, titlesIn({ local: { "task:1": "Other" } })),
      ).toBe("Thread no longer available");
      expect(
        copy.relabelThreadLinks(
          literalUrl,
          local,
          titlesIn({ local: { "task%3A1": "Literal", "task:1": "Other" } }),
        ),
      ).toBe("[Literal](t3-thread://v2/local/task%3A1)");
    });

    it.each(["", "!"])("rewrites a plain multiline label (%j)", (prefix) => {
      const markdown = `${prefix}[Release\nnotes](https://app.t3.codes/threads/there/t1)`;
      expect(links.replaceThreadLinks(markdown, (_link, label) => `{${label}}`)).toBe(
        `${prefix}{Release\nnotes}`,
      );
    });

    it.each([
      ["Release [draft]", String.raw`https://app.t3.codes/threads/there/task\.foo`, "task.foo"],
      ["Release [draft]", "https://app.t3.codes/threads/there/task&#46;foo", "task.foo"],
      ['Release <i title="][">', "https://app.t3.codes/threads/there/t1", "t1"],
      ["Release [draft]\nnotes", "https://app.t3.codes/threads/there/t1", "t1"],
      ["Release [draft]", " https://app.t3.codes/threads/there/t1 ", "t1"],
      ["Release `[` notes", "https://app.t3.codes/threads/there/t1", "t1"],
      [String.raw`Release [[draft]] \[notes\]`, "<t3-thread://v2/there/t1>", "t1"],
      ["Release [draft]", "t3-thread://v2/there/task(a)", "task(a)"],
      ["Release [draft]", "<https://app.t3.codes/threads/there/t1>", "t1"],
    ])(
      "rewrites the whole link with nested label %s and destination %s",
      (label, href, threadId) => {
        expect(
          links.replaceThreadLinks(
            `See [${label}](${href}).`,
            (link, text) => `{${link.threadId}: ${text}}`,
          ),
        ).toBe(`See {${threadId}: ${label}}.`);
      },
    );

    it.each(["", "!"])("keeps a thread URL inside an ordinary destination (%j)", (prefix) => {
      const markdown = `${prefix}[Read [draft] https://app.t3.codes/threads/there/t1](https://example.com)`;
      expect(links.replaceThreadLinks(markdown, () => "linked")).toBe(markdown);
    });

    it("rewrites a thread destination on a nested-bracket image like a flat image", () => {
      const markdown = "![Release [draft]](https://app.t3.codes/threads/there/t1)";
      expect(links.replaceThreadLinks(markdown, (_link, label) => `{${label}}`)).toBe(
        "!{Release [draft]}",
      );
    });

    it("rewrites a nested label when Markdown nesting exceeds GFM's stack", () => {
      const quotes = ">".repeat(6000);
      const markdown = `${quotes} [Release [draft]](https://app.t3.codes/threads/there/t1)`;
      expect(links.replaceThreadLinks(markdown, () => "linked")).toBe(`${quotes} linked`);
    });
  });

  it("escapes every id character a sentence or path could claim", () => {
    const thread = ref("env.1", "thread:delegated/mcp%3A1.");
    expect(hostedThreadLink(thread, "https://app.fork.test/")).toBe(
      "https://app.fork.test/threads/env%2E1/thread%3Adelegated%2Fmcp%253A1%2E",
    );
  });

  it("writes a copied link a reader can follow, labeled when it has a title", () => {
    const fork = "https://app.fork.test";
    expect(formatHostedThreadLink(ref("e", "t1"), "Fix [ci]", fork)).toBe(
      "[Fix \\[ci\\]](https://app.fork.test/threads/e/t1)",
    );
    expect(formatHostedThreadLink(ref("e", "t1"), " ", fork)).toBe(
      "https://app.fork.test/threads/e/t1",
    );
  });

  // s2code fork: no hosted app by default.
  it("copies a v2 link without a hosted app, and reads no hosted path as a link", () => {
    expect(hostedThreadLink(ref("e", "t1"))).toBe("<t3-thread://v2/e/t1>");
    expect(formatHostedThreadLink(ref("e", "t1"), "Fix [ci]")).toBe(
      "[Fix \\[ci\\]](t3-thread://v2/e/t1)",
    );
    expect(parseThreadLinkHref("https://app.t3.codes/threads/env-1/thread-1")).toBeNull();
    expect(parseThreadLinkHref("/threads/env-1/thread-1")).toBeNull();
    const text = "See src/threads/there/t1 and https://app.t3.codes/threads/there/t1.";
    expect(relabelThreadLinks(text, local, titlesIn({ there: { t1: "There" } }))).toBe(text);
    expect(threadLinkRefs(text, local)).toEqual([]);
  });

  it("leaves hosted links unchanged even beside or inside other links", () => {
    const hosted = "https://app.t3.codes/threads/there/t1";
    const title = titlesIn({ there: { t1: "There" } });
    for (const markdown of [
      `https://example.com/?next=${hosted}`,
      `[Example](https://example.com/?next=${hosted})`,
      `[ ${hosted} ](https://example.com)`,
      `[${hosted}](<https://example.com/a b> "Title")`,
      `[${hosted}]( https://example.com "Example")`,
      `[${hosted}](\n<https://example.com>)`,
      `[${hosted}]( "two words")`,
      `[${hosted}](<https://example.com/a\\>b>)`,
      `[${hosted}]( https://example.com/a(b(c))) ${hosted}`,
      `[${hosted}](https://example.com/a\\(b) ${hosted}`,
      `[${hosted}](https://example.com/a(b ${hosted})`,
      `[${hosted}]( https://example.com) ${hosted}`,
      `[a](https://example.com/x_(y)) ${hosted}`,
      `(${hosted}) **${hosted}**`,
      `[[[ [old](${hosted})`,
      `\\\\[old](${hosted})`,
      `\\\\\\\\[old](${hosted})`,
      `\\[old](${hosted})`,
      `\\[ ${hosted} ](https://example.com)`,
      "\\[old](t3-thread://v2/there/t1) \\<t3-thread://v2/there/t1>",
    ]) {
      expect(relabelThreadLinks(markdown, local, title)).toBe(markdown);
      expect(threadLinkRefs(markdown, local)).toEqual([]);
    }
  });

  it("rewrites a hosted link after many unclosed website links", () => {
    const openers = "[x](".repeat(50_000);
    expect(replaceThreadLinks(`${openers} <t3-thread://v2/local/prose>`, () => "linked")).toBe(
      `${openers} linked`,
    );
  });

  it("titles hosted links in every Markdown form and writes them as v2 links", () => {
    const title = titlesIn({ there: { t1: "There" }, local: { "task.foo": "Dotted" } });
    expect(
      copy.relabelThreadLinks(
        [
          "See https://app.t3.codes/threads/there/t1.",
          "See https://app.t3.codes/threads/local/task.foo.",
          "Did you check https://app.t3.codes/threads/there/t1?",
          "(https://app.t3.codes/threads/there/t1?)",
          "https://app.t3.codes/threads/there/t1?.x",
          "[old](https://app.t3.codes/threads/there/t1)",
          "<https://app.t3.codes/threads/there/t1>",
          "`https://app.t3.codes/threads/there/t1`",
          "https://app.t3.codes/threads/there/t1?prompt=go",
          "https://app.t3.codes/threads/local/task.foo?prompt=go",
          "https://app.t3.codes/threads/local/task.foo/extra",
          "https://app.t3.codes/threads/local/mcp:launch:1234",
          "https://app.t3.codes/threads/there/t1+extra https://app.t3.codes/threads/there/t1&a=1",
          "https://app.t3.codes/threads/there/t1;v=2 https://app.t3.codes/threads/there/t1!v2",
          "[https://app.t3.codes/threads/there/t1] https://app.t3.codes/threads/there/t1。",
          'https://app.t3.codes/threads/there/t1&amp; https://app.t3.codes/threads/there/t1<a title="https://app.t3.codes/threads/there/t1">x</a>',
          "“https://app.t3.codes/threads/there/t1” https://app.t3.codes/threads/there/t1’s https://app.t3.codes/threads/there/t1… https://app.t3.codes/threads/there/t1🎉",
        ].join("\n"),
        local,
        title,
      ),
    ).toBe(
      [
        "See [There](t3-thread://v2/there/t1).",
        "See [Dotted](t3-thread://v2/local/task.foo).",
        "Did you check [There](t3-thread://v2/there/t1)?",
        "([There](t3-thread://v2/there/t1)?)",
        "https://app.t3.codes/threads/there/t1?.x",
        "[There](t3-thread://v2/there/t1)",
        "[There](t3-thread://v2/there/t1)",
        "`https://app.t3.codes/threads/there/t1`",
        "https://app.t3.codes/threads/there/t1?prompt=go",
        "https://app.t3.codes/threads/local/task.foo?prompt=go",
        "https://app.t3.codes/threads/local/task.foo/extra",
        "https://app.t3.codes/threads/local/mcp:launch:1234",
        "https://app.t3.codes/threads/there/t1+extra https://app.t3.codes/threads/there/t1&a=1",
        "https://app.t3.codes/threads/there/t1;v=2 https://app.t3.codes/threads/there/t1!v2",
        "[[There](t3-thread://v2/there/t1)] [There](t3-thread://v2/there/t1)。",
        '[There](t3-thread://v2/there/t1)&amp; [There](t3-thread://v2/there/t1)<a title="https://app.t3.codes/threads/there/t1">x</a>',
        "“[There](t3-thread://v2/there/t1)” [There](t3-thread://v2/there/t1)’s [There](t3-thread://v2/there/t1)… [There](t3-thread://v2/there/t1)🎉",
      ].join("\n"),
    );
    expect(
      links.threadLinkRefs("|a|\n|-|\n|https://app.t3.codes/threads/local/t1|", local),
    ).toEqual([ref("local", "t1")]);
  });

  it("keeps Markdown reference link definitions intact when relabeling", () => {
    const { relabelThreadLinks } = copy;
    const { threadLinkRefs } = links;
    const hosted = "https://app.t3.codes/threads/local/demo";
    for (const markdown of [
      `[Review][thread]\n\n[thread]: ${hosted}`,
      `[Review][thread]\n\n[thread]:${hosted}`,
      `[Review][thread]\n\n[thread]: <${hosted}>`,
      `[Review][thread]\n\n[thread]: <t3-thread://v2/local/demo>`,
      `[Review][thread]\n\n[thread]:\n  ${hosted}`,
      `[Review][thread]\n\n  [thread]: ${hosted} "Demo"`,
      `> [Review][thread]\n>\n> [thread]: ${hosted}`,
    ]) {
      for (const title of [() => "Demo", () => undefined]) {
        expect(relabelThreadLinks(markdown, local, title)).toBe(markdown);
      }
    }

    const withLiveAfter = `[Review][thread]\n\n[thread]: ${hosted}\n\nSee ${hosted}`;
    expect(relabelThreadLinks(withLiveAfter, local, () => "Demo")).toBe(
      `[Review][thread]\n\n[thread]: ${hosted}\n\nSee [Demo](t3-thread://v2/local/demo)`,
    );

    for (const markdown of [
      `[${hosted}][site]\n\n[site]: https://example.com`,
      `![${hosted}][site]\n\n[site]: https://example.com`,
    ]) {
      expect(relabelThreadLinks(markdown, local, () => "Demo")).toBe(markdown);
      expect(threadLinkRefs(markdown, local)).toEqual([]);
    }
    const labelWithLiveAfter = `[${hosted}][site]\n\n[site]: https://example.com\n\n${hosted}`;
    expect(relabelThreadLinks(labelWithLiveAfter, local, () => "Demo")).toBe(
      `[${hosted}][site]\n\n[site]: https://example.com\n\n[Demo](t3-thread://v2/local/demo)`,
    );

    const paragraphContinuation = `Intro\n[thread]: ${hosted}`;
    expect(relabelThreadLinks(paragraphContinuation, local, () => "Demo")).toBe(
      `Intro\n[thread]: [Demo](t3-thread://v2/local/demo)`,
    );
  });

  it("keeps relabeled links navigable when the thread id contains a space", () => {
    const linkUrl = (markdown: string) => {
      const paragraph = unified().use(remarkParse).parse(markdown).children[0];
      const node = paragraph?.type === "paragraph" ? paragraph.children[0] : undefined;
      return node?.type === "link" ? node.url : undefined;
    };
    const thread = ref("local", "work item");
    const titles = titlesIn({ local: { "work item": "Review", "work%20item": "Encoded" } });

    const relabeled = copy.relabelThreadLinks(links.hostedThreadLink(thread), local, titles);
    expect(links.parseThreadLinkHref(linkUrl(relabeled) ?? "")).toEqual({
      ...thread,
      hosted: true,
    });
    expect(links.threadLinkRefs(relabeled, local)).toEqual([thread]);

    const forkLink = hostedThreadLink(thread);
    expect(forkLink).toBe("<t3-thread://v2/local/work%20item>");
    expect(
      threadLinkCandidates(parseThreadLinkHref(linkUrl(forkLink) ?? "")!, local),
    ).toContainEqual(thread);

    const v1Relabeled = relabelThreadLinks("[old](t3-thread://v1/work%20item)", local, titles);
    expect(linkUrl(v1Relabeled)).toBe("t3-thread://v1/work%20item");
    expect(formatThreadLink(v1("work item"))).toBe("<t3-thread://v1/work%20item>");
  });
});
