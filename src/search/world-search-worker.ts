import FlexSearch from "flexsearch";
import { preparedWorldPart } from "../telescope/prepared-world-cache";

type Row = { id: string; searchText: string };
const ids: string[] = [];
const slots = new Map<string, number>();
let rows: { id: number; searchText: string }[] = [];
const makeIndex = () => new FlexSearch.Document<{id: number; searchText: string}>({
  document: { id: "id", index: ["searchText"] }, tokenize: "forward",
});
const index = makeIndex();

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "rows") {
      for (const row of data.rows as Row[]) {
        let slot = slots.get(row.id);
        if (slot === undefined) { slot = ids.length; ids.push(row.id); slots.set(row.id, slot); }
        rows.push({ id: slot, searchText: row.searchText });
      }
    } else if (data.type === "finish") {
      // The exact localized corpus covers filters, unlocks, alternate languages
      // and translations arriving after startup. Hash away from the UI thread.
      const source = new TextEncoder().encode(JSON.stringify(rows));
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", source));
      const part = "search/" + Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
      let built = false;
      const segments = await preparedWorldPart(data.world, part, async () => {
        for (const row of rows) index.add(row);
        built = true;
        const segments: [string, string][] = [];
        await index.export(async (key, value) => { segments.push([key, value]); });
        return segments;
      });
      rows = []; slots.clear();
      if (!built) for (const [key, value] of segments) index.import(key, value);
      self.postMessage({ type: "ready", restored: !built });
    } else if (data.type === "query") {
      const matches = new Set<string>();
      for (const term of data.terms) {
        for (const field of index.search(term, 10000))
          for (const id of field.result) matches.add(ids[Number(id)]);
      }
      self.postMessage({ type: "result", query: data.query, ids: [...matches] });
    }
  } catch (error) {
    self.postMessage({ type: "error", message: String(error) });
  }
};
