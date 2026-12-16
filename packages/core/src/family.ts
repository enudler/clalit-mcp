import { AsyncLocalStorage } from "node:async_hooks";
import * as cheerio from "cheerio";
import { PORTAL_ORIGIN } from "./constants.js";
import { ClalitError } from "./errors.js";
import type { ClalitTransport } from "./transport.js";
import { readText } from "./transport.js";
import { buildPostBackBody, extractWebFormsState } from "./webforms.js";

const HOME = PORTAL_ORIGIN + "/OnlineWeb/Services/FamilyHomePage.aspx";

export class FamilyError extends ClalitError {
  constructor(message: string) {
    super("FAMILY_MEMBER", message);
  }
}

export interface FamilyMember {
  /** First name, as the portal's family tabs show it. */
  name: string;
  selected: boolean;
}

export interface FamilyPage {
  members: Array<FamilyMember & { target: string }>;
  /** True when the tab selected is the person who signed in (`au` equals `cu`). */
  ownerSelected: boolean;
}

/** The family tabs of any signed-in portal page. An account with no linked members has none. */
export function parseFamilyHtml(html: string): FamilyPage {
  const $ = cheerio.load(html);
  const members = $("#PersonsList li")
    .map((_, li) => ({
      name: $(li).find(".FirstNameTxt").text().trim(),
      selected: $(li).hasClass("selectedUser"),
      target: /__doPostBack\('([^']+)'/.exec($(li).find("a.lnkChild1").attr("href") ?? "")?.[1] ?? "",
    }))
    .get()
    .filter((m) => m.name && m.target);
  const au = $("input[name$='$au']").attr("value");
  const cu = $("input[name$='$cu']").attr("value");
  // A page without the family control says nothing about who is selected, and must not read as "the owner is".
  if (!au || !cu) throw new FamilyError("The portal page does not say which family member is selected.");
  return { members, ownerSelected: au === cu };
}

/**
 * Whose record the portal session is showing. The selection is server-side
 * session state, so everything that reads or writes for a member runs through
 * `run`, one at a time, and starts by making sure that member is the one selected.
 */
export class FamilyScope {
  // ponytail: serialized within this process only. One server per session; a lock file in the config dir if a second process ever shares it.
  #queue: Promise<unknown> = Promise.resolve();
  #owner: string | undefined;
  readonly #running = new AsyncLocalStorage<{ member: string | undefined; selected: string | undefined }>();

  constructor(private readonly transport: ClalitTransport) {}

  /** Runs `fn` with `member` selected (the signed-in person when omitted). `fn` gets the selected first name. */
  run<T>(member: string | undefined, fn: (selected: string | undefined) => Promise<T>): Promise<T> {
    // A call made from inside a run (an export reading a detail while it lists) is part of that run: queueing it would wait on itself.
    const outer = this.#running.getStore();
    if (outer) {
      if (outer.member !== member) return Promise.reject(new FamilyError("A call for one family member cannot start a call for another."));
      return fn(outer.selected);
    }
    const next = this.#queue.then(async () => {
      const selected = await this.#select(member);
      return this.#running.run({ member, selected }, () => fn(selected));
    });
    this.#queue = next.catch(() => undefined);
    return next;
  }

  list(): Promise<FamilyMember[]> {
    const next = this.#queue.then(async () => (await this.#read()).members.map(({ name, selected }) => ({ name, selected })));
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #read(): Promise<FamilyPage & { html: string }> {
    const html = await readText(await this.transport.request(HOME));
    const page = parseFamilyHtml(html);
    if (page.ownerSelected) this.#owner = page.members.find((m) => m.selected)?.name;
    return { ...page, html };
  }

  async #switch(from: { html: string }, target: string): Promise<FamilyPage & { html: string }> {
    const res = await this.transport.request(HOME, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: buildPostBackBody(extractWebFormsState(from.html), {}, target, ""),
    });
    await res.arrayBuffer();
    return this.#read();
  }

  async #select(member: string | undefined): Promise<string | undefined> {
    let page = await this.#read();
    if (page.members.length === 0) {
      if (member) throw new FamilyError("This account has no linked family members.");
      if (!page.ownerSelected) throw new FamilyError("The portal is showing someone else's record and offers no way back to the signed-in person's. Nothing was done.");
      return undefined;
    }
    if (member === undefined) {
      if (!page.ownerSelected) {
        // ponytail: the owner's tab carries no mark of its own, so when it is not remembered each tab is tried until au equals cu.
        const candidates = page.members.filter((m) => !m.selected && (!this.#owner || m.name === this.#owner));
        for (const candidate of candidates) {
          page = await this.#switch(page, candidate.target);
          if (page.ownerSelected) break;
        }
        if (!page.ownerSelected) throw new FamilyError("Could not return to the signed-in person's own record.");
      }
      return page.members.find((m) => m.selected)?.name;
    }
    const wanted = member.trim();
    const matches = page.members.filter((m) => m.name === wanted);
    if (matches.length !== 1) {
      throw new FamilyError(`No single family member is named "${wanted}". Members: ${page.members.map((m) => m.name).join(", ")}.`);
    }
    if (!matches[0]!.selected) page = await this.#switch(page, matches[0]!.target);
    const selected = page.members.find((m) => m.selected)?.name;
    if (selected !== wanted) throw new FamilyError(`The portal did not switch to "${wanted}".`);
    return selected;
  }
}
