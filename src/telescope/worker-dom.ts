// Install the small DOM surface needed by Telescope before importing its
// modules. Neither worker should evaluate UI modules or start the app.
if (typeof document === "undefined") {
  (globalThis as any).document = {
    createElement: (tag: string) => {
      if (tag === "canvas" && typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(1, 1);
      const el: any = { style: {}, children: [] };
      el.appendChild = (child: any) => el.children.push(child);
      el.setAttribute = () => {};
      el.remove = () => {};
      return el;
    },
    getElementById: () => null,
    body: {
      appendChild: () => {}
    }
  };
}
if (typeof window === "undefined") {
  (globalThis as any).window = self;
}
