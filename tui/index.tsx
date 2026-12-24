/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import type { JSX } from "@opentui/solid";
import type { SlotMap } from "@opencode/plugin/tui/context";
import { For, Show, createEffect, createMemo, createRoot, createSignal } from "solid-js";
import { writeFileSync } from "node:fs";
import { MINUTE_GUARD_MS, MINUTE_MS, createEngine } from "../gui/shared/engine.js";
import { createPresenter } from "../gui/shared/present.js";

type SavedBox = { saved: unknown };
type DetailLine = {
  text: string;
  tone?: "base" | "weak" | "warning" | "success" | "danger";
  kind?: "heading" | "subheading" | "value" | "text" | "weak";
};
type TuiModel = { providerID: string; modelID: string; variant?: string };

async function fetchAsync(request: {
  url: string;
  method: "GET";
  headers: Record<string, string>;
  timeoutSec: number;
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutSec * 1000);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      signal: controller.signal,
    });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function modelFromSelected(current: TuiModel | undefined, context: any) {
  if (!current) return null;
  let name = "";
  try {
    const list = context.location ? context.data.location.model.list(context.location) : undefined;
    const found =
      list?.find(
        (item: any) => item.providerID === current.providerID && item.modelID === current.modelID,
      ) ?? list?.find((item: any) => item.modelID === current.modelID);
    if (found?.name) name = found.name;
  } catch {}
  return { providerId: current.providerID, modelId: current.modelID, name };
}

export default Plugin.define({
  id: "peak-usage.tui",
  setup(context) {
    const presenter = createPresenter();
    let disposeRoot = () => {};
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let renderPill: ((input: SlotMap["prompt.footer.status"]) => JSX.Element) | undefined;
    let refreshFromCommand: () => Promise<void> = async () => {};
    let openFromCommand: () => void = () => {};

    createRoot((dispose) => {
      disposeRoot = dispose;
      const [revision, setRevision] = createSignal(0);
      const [now, setNow] = createSignal(Date.now());
      const [catalogStore, updateCatalog] = context.storage.store<SavedBox>("catalog", {
        initial: { saved: null },
      });
      const [endpointStore, updateEndpoints] = context.storage.store<SavedBox>("openrouterEndpoints", {
        initial: { saved: null },
      });

      const engine = createEngine({
        now: () => Date.now(),
        fetchAsync: (request: {
          url: string;
          method: "GET";
          headers: Record<string, string>;
          timeoutSec: number;
        }) => fetchAsync(request),
        readStore: (name: string) => {
          try {
            if (name === "catalog") return catalogStore.saved;
            if (name === "openrouterEndpoints") return endpointStore.saved;
          } catch {}
          return null;
        },
        writeStore: (name: string, value: unknown) => {
          try {
            const update = name === "catalog" ? updateCatalog : updateEndpoints;
            void Promise.resolve(
              update((draft) => {
                draft.saved = value;
              }),
            ).catch(() => {});
          } catch {}
        },
        onChange: () => {
          setRevision((value) => value + 1);
        },
      });

      const selected = createMemo(() => context.ui.model.current() as TuiModel | undefined);

      const currentInfo = createMemo(() => {
        revision();
        const at = now();
        const model = modelFromSelected(selected(), context);
        if (!model) return { kind: "no-model" } as any;
        return engine.statusForModel(model, at) as any;
      });

      function maybeRefreshSelected() {
        const model = modelFromSelected(selected(), context);
        if (model) engine.maybeRefresh(model);
      }

      createEffect(() => {
        selected();
        maybeRefreshSelected();
      });
      // Hosts may flush effects later; cover startup explicitly too.
      maybeRefreshSelected();

      function feedbackColor(kind: "warning" | "success" | "error" | "info") {
        return context.theme.text.feedback[kind].base;
      }

      function toneColor(tone: "warning" | "success") {
        return tone === "warning" ? feedbackColor("warning") : feedbackColor("success");
      }

      function lineColor(line: DetailLine) {
        if (line.tone === "warning") return feedbackColor("warning");
        if (line.tone === "success") return feedbackColor("success");
        if (line.tone === "danger") return feedbackColor("error");
        if (line.tone === "weak" || line.kind === "weak" || line.kind === "subheading") {
          return context.theme.text.muted;
        }
        return context.theme.text.base;
      }

      async function refreshActive() {
        const before = currentInfo();
        if (before.kind !== "no-model" && before.kind !== "unsupported-provider") {
          await engine.refreshEntry(before.source, before.model);
        }
        setNow(Date.now());
        return currentInfo();
      }

      async function refreshAndToast() {
        const after = await refreshActive();
        if (disposed) return;
        const toast = presenter.toastFor(after, Date.now());
        context.ui.toast.show({
          title: toast.title,
          message: toast.description,
          variant: toast.tone,
        });
      }

      function PeakDetails() {
        const detail = createMemo(() => presenter.detailFor(currentInfo(), now()));
        return (
          <box flexDirection="column" gap={1} padding={1}>
            <text fg={context.theme.text.base}>{detail().title}</text>
            <Show when={detail().subtitle}>
              <text fg={context.theme.text.muted} wrapMode="word">
                {detail().subtitle ?? ""}
              </text>
            </Show>
            <For each={detail().lines}>
              {(line: DetailLine) => (
                <text fg={lineColor(line)} wrapMode="word">
                  {line.text}
                </text>
              )}
            </For>
            <box flexDirection="row" gap={2}>
              <box
                onMouseUp={(e: any) => {
                  try {
                    if (e && typeof e.button === "number" && e.button !== 0) return;
                  } catch {}
                  void refreshActive();
                }}
              >
                <text fg={context.theme.text.feedback.success.base}>[ Refresh pricing ]</text>
              </box>
              <box
                onMouseUp={(e: any) => {
                  try {
                    if (e && typeof e.button === "number" && e.button !== 0) return;
                  } catch {}
                  context.ui.dialog.clear();
                }}
              >
                <text fg={context.theme.text.muted}>[ Close ]</text>
              </box>
            </box>
          </box>
        );
      }

      function showDetails() {
        context.ui.dialog.show(() => <PeakDetails />, () => {});
        try {
          context.ui.dialog.set({ size: "large", centered: true });
        } catch {}
      }

      function Pill(props: { input: SlotMap["prompt.footer.status"] }) {
        const pill = createMemo(() => presenter.pillFor(currentInfo(), now()));
        return (
          <Show when={pill()}>
            {(value) => (
              <box
                flexDirection="row"
                gap={1}
                onMouseUp={(e: any) => {
                  try {
                    if (e && typeof e.button === "number" && e.button !== 0) return;
                  } catch {}
                  if (props.input.mode === "shell") return;
                  showDetails();
                }}
              >
                <text fg={toneColor(value().tone)}>●</text>
                <text fg={context.theme.text.base}>{value().label}</text>
              </box>
            )}
          </Show>
        );
      }

      renderPill = (input) => <Pill input={input} />;
      refreshFromCommand = refreshAndToast;
      openFromCommand = showDetails;

      function scheduleMinute() {
        if (disposed) return;
        const target = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
        const delay = Math.max(10, target - Date.now() + MINUTE_GUARD_MS);
        timer = setTimeout(() => {
          if (disposed) return;
          const at = Date.now();
          if (at < target) {
            scheduleMinute();
            return;
          }
          setNow(at);
          maybeRefreshSelected();
          scheduleMinute();
        }, delay);
      }
      scheduleMinute();

      // Keep model metadata available for detail titles where the host supports it.
      try {
        const pending = context.data.location.model.sync(context.location);
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      } catch {}
    });

    // Register host contributions outside createRoot so they keep the host's
    // Solid context (keymap.layer needs the host Keymap.Provider).
    const unregisterSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => (renderPill ? renderPill(input) : <text fg={context.theme.text.base}></text>),
    });

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "peak-usage.status",
          title: "Peak Usage: Refresh pricing & show status",
          description:
            "Refresh the active provider's Go catalog or selected OpenRouter model's endpoint catalog and report the peak or off-peak status.",
          group: "Peak Usage",
          palette: true,
          slash: { name: "peak-usage" },
          suggested: true,
          run: async () => {
            await refreshFromCommand();
          },
        },
        {
          id: "peak-usage.details",
          title: "Peak Usage: Open pricing details",
          description: "Show the current billing state, next window, rates or endpoint breakdown, and catalog source.",
          group: "Peak Usage",
          palette: true,
          run: () => {
            openFromCommand();
          },
        },
      ],
    }));

    if (typeof process !== "undefined" && process.env.PEAK_USAGE_TUI_LOAD_MARKER) {
      try {
        writeFileSync(process.env.PEAK_USAGE_TUI_LOAD_MARKER, "peak-usage.tui\n");
      } catch {}
    }

    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      unregisterSlot();
      disposeRoot();
    };
  },
});
