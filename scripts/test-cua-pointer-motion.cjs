// Run in the checkout: node scripts/test-cua-pointer-motion.cjs
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path"),
  { webkit } = require("playwright");
require("tsx/cjs");
const { TaskLiveViews } = require("../src/gateway/task-live-view.ts");
const {
  reportCuaPoint,
  frameCuaPoint,
} = require("../src/gateway/cua-pointer.ts");
(async () => {
  const v = new TaskLiveViews(() => true),
    bounds = { left: -100, top: -50, width: 200, height: 100 };
  v.bind("one", "a", "device");
  await v.agent(
    "a",
    "desktop_click",
    async () => {
      reportCuaPoint("desktop", "window", 0, 0, undefined, true);
    },
    () => {},
  );
  const r = v.get("a", "device"),
    read = () => frameCuaPoint(r, "desktop", "window", bounds);
  assert.deepEqual([read().x, read().y], [0.5, 0.5]);
  assert.equal(read().clicked, true);
  const id = read().id;
  await new Promise(r => setTimeout(r, 1510));
  assert.equal(read().clicked, false, 'late viewer gets the pointer, not a stale click');
  assert.equal(read().id, id);
  assert(!v.get("a", "other"));
  assert(!frameCuaPoint(r, "browser", "window", bounds));
  assert(!frameCuaPoint(r, "desktop", "different", bounds));
  assert(!read());
  await v.agent(
    "a",
    "desktop_click",
    async () => reportCuaPoint("desktop", "window", 1, 1),
    () => {},
  );
  v.take(r);
  assert(!read());
  v.release(r);
  assert(!read());
  console.log(
    "PASS run/frame identity, negative monitor origin, no receipt after takeover or target switch",
  );
  const b = await webkit.launch();
  try {
    for (const surface of ["browser", "desktop"]) {
      const p = await b.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
      });
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      await p.route("http://fixture/**", (r) => {
        let u = new URL(r.request().url());
        if (u.pathname === "/")
          return r.fulfill({
            contentType: "text/html",
            body: '<meta name="viewport" content="width=device-width"><style>.pm-task-live-feed{position:relative;width:300px;height:150px;padding:0;border:0}img{width:100%;height:100%}</style><main></main>',
          });
        return r.fulfill({
          contentType: "text/javascript",
          body: fs.readFileSync(
            path.join(__dirname, "../web-ui/src", u.pathname.slice(1)),
            "utf8",
          ),
        });
      });
      await p.goto("http://fixture/");
      await p.evaluate(async (surface) => {
        const { mountTaskLive } = await import("/mobile/mobile-task-live.js");
        const c = document.createElement("canvas");
        c.width = 600;
        c.height = 300;
        const image = c.toDataURL("image/jpeg");
        const animate = Element.prototype.animate;
        window.rings = [];
        Element.prototype.animate = function(...args) {
          if (this.matches('.prom-cua-click-ring')) window.rings.push(this.parentNode.style.transform);
          return animate.apply(this,args);
        };
        window.which = 1;
        window.held = false;
        window.stopView = mountTaskLive(
          document.querySelector("main"),
          () => "a",
          async (url) =>
            url.endsWith("/state")
              ? {
                  active: true,
                  run: "one",
                  surface,
                  surfaces: [surface],
                  held: window.held,
                }
              : {
                  id: "frame",
                  image,
                  motion: {
                    id: String(window.which),
                    space: surface,
                    clicked: window.which > 1,
                    x: [1,4].includes(window.which) ? 0.15 : 0.8,
                    y: 0.5,
                  },
                },
        );
      }, surface);
      const cursor = p.locator(".pm-task-live-card .prom-cua-mark");
      await p.waitForFunction(
        () => document.querySelector(".prom-cua-mark")?.hidden === false,
      );
      const transforms = await p.evaluate(async () => {
        const el = document.querySelector(".prom-cua-mark");
        const pts = new Set();
        window.which = 2;
        let end = performance.now() + 2500;
        while (performance.now() < end) {
          await new Promise(requestAnimationFrame);
          pts.add(el.style.transform);
          if (
            pts.size > 3 &&
            !el.getAnimations({ subtree: true }).length &&
            el.style.transform.includes("240px")
          )
            break;
        }
        return [...pts];
      });
      assert(transforms.length > 3, JSON.stringify(transforms));
      assert.equal(
        await cursor.evaluate((e) => getComputedStyle(e).pointerEvents),
        "none",
      );
      assert.equal(await p.evaluate(() => window.rings.length), 1, 'movement alone does not pulse; confirmed click pulses once');
      assert.match(await p.evaluate(() => window.rings[0]), /240px/, 'ring starts after landing');
      await p.evaluate(() => { window.which = 3; }); // A second click at exactly the same coordinates.
      await p.waitForFunction(() => window.rings.length === 2);
      const bloom = await p.locator('.pm-task-live-card .prom-cua-click-ring').evaluate(r => {
        const anim = r.getAnimations()[0]; anim.pause();
        const samples = [0, 300, 700, 1100, 1440].map(ms => {
          anim.currentTime = ms;
          return [Number(getComputedStyle(r).opacity), r.getBoundingClientRect().width];
        });
        anim.play(); return samples;
      });
      assert(bloom[0][0] < .03 && bloom[1][0] > .75 && bloom[2][0] > .7 && bloom[3][0] > .2 && bloom[4][0] < .04, JSON.stringify(bloom));
      assert(bloom[2][1] > 30 && bloom[3][1] > bloom[2][1], 'ring remains legible in the compact preview');
      await p.locator('[data-act="open"]').first().click();
      await p.waitForTimeout(900);
      assert.equal(await p.evaluate(() => window.rings.length), 2, 'frame refresh and fullscreen remount must not replay a click');
      await p.emulateMedia({ reducedMotion: "reduce" });
      await p.evaluate(() => {
        window.which = 4;
      });
      await p.waitForFunction(() =>
        document
          .querySelector(".prom-cua-mark")
          .style.transform.includes("45px"),
      );
      await p.evaluate(() => {
        window.held = true;
      });
      await p.waitForFunction(
        () => document.querySelector(".prom-cua-mark")?.hidden,
      );
      assert.equal(await p.evaluate(() => window.rings.length), 2, 'Reduce Motion suppresses click feedback');
      assert.deepEqual(errors, []);
      console.log(
        "PASS mobile WebKit " +
          surface +
          " card: interpolated positions, reduced motion, click-through, takeover",
      );
      await p.close();
    }
    // In-stream card: rides the live turn's slot, falls back above the composer without it.
    const p = await b.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.route("http://fixture/**", (r) => {
      const u = new URL(r.request().url());
      return u.pathname === "/"
        ? r.fulfill({ contentType: "text/html", body: '<meta name="viewport" content="width=device-width"><main><div id="pm-chat-body"><div id="pm-chat-thread"><div class="pm-task-live-slot"></div></div></div></main>' })
        : r.fulfill({ contentType: "text/javascript", body: fs.readFileSync(path.join(__dirname, "../web-ui/src", u.pathname.slice(1)), "utf8") });
    });
    await p.goto("http://fixture/");
    await p.evaluate(async () => {
      const { mountTaskLive } = await import("/mobile/mobile-task-live.js");
      const image = Object.assign(document.createElement("canvas"), { width: 60, height: 30 }).toDataURL("image/jpeg");
      mountTaskLive(document.querySelector("main"), () => "a", async (url) =>
        url.endsWith("/state") ? { active: true, run: "one", surface: "browser", surfaces: ["browser"], held: false } : { id: "f", image });
    });
    const inSlot = () => p.evaluate(() => !!document.querySelector("#pm-chat-thread > .pm-task-live-slot .pm-task-live-dock.is-inline .pm-task-live-card"));
    await p.waitForFunction(() => document.querySelector(".pm-task-live-slot .pm-task-live-open"));
    assert.equal((await p.textContent(".pm-task-live-slot .pm-task-live-open")).trim(), "Open browser");
    const opened = () => p.evaluate(() => document.querySelector(".pm-task-live-view").open);
    await p.evaluate(() => document.querySelector(".pm-task-live-slot .pm-task-live-feed").click());
    assert.equal(await opened(), false, "the preview picture does not open Live View");
    const body = () => p.evaluate(() => document.querySelectorAll(".pm-task-live-slot :is(.pm-task-live-feed, .pm-task-live-open)").length);
    const head = () => p.evaluate(() => document.querySelector(".pm-task-live-slot .pm-task-live-head").click());
    await head();
    assert.equal(await body(), 0, "header tap minimizes the card");
    assert.equal(await opened(), false);
    await head();
    assert.equal(await body(), 2, "header tap restores the card");
    await p.evaluate(() => document.querySelector(".pm-task-live-slot .pm-task-live-open").click());
    assert.equal(await opened(), true, "Open button opens Live View");
    await p.evaluate(() => document.querySelector(".pm-task-live-view [data-act=back]").click());
    await p.waitForFunction(() => document.querySelector(".pm-task-live-slot .pm-task-live-open"));
    await p.evaluate(() => document.querySelector(".pm-task-live-slot").remove());
    await p.waitForFunction(() => !document.querySelector(".pm-task-live-dock")?.classList.contains("is-inline"));
    assert.equal(await inSlot(), false, "card returns above the composer when the turn ends");
    await p.evaluate(() => document.querySelector("#pm-chat-thread").append(Object.assign(document.createElement("div"), { className: "pm-task-live-slot" })));
    await p.waitForFunction(() => document.querySelector(".pm-task-live-slot .pm-task-live-card"));
    assert.equal(await inSlot(), true, "card re-homes into the next live turn");
    assert.deepEqual(errors, []);
    console.log("PASS mobile WebKit in-stream card: slot, fallback, re-home");
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
