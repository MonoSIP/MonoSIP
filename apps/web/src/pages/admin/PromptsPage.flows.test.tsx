import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Prompts page flows: list (manual prompts + TTS cache), TTS status badge,
 * create via TTS or file upload, validation, per-row replace / synthesize /
 * delete, and streamed playback. `api`, `sonner`, `fetch` and the media
 * element are the mocked boundaries.
 */

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: vi.fn(),
    put: vi.fn(),
    delete: (...a: unknown[]) => apiDelete(...a),
  },
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }) };
});
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: vi.fn(),
  },
}));

import { PromptsPage } from "./PromptsPage";
import { chooseOption, deferred, renderPage } from "./admin-flows.helpers";
import { invokeClick, reactHandler } from "./admin-cov.test-utils";

type Prompt = Record<string, unknown>;

const manual: Prompt = {
  source: "prompt",
  id: "p1",
  name: "welcome",
  language: "tr",
  ttsText: "Hoş geldiniz",
  filePath: "/data/p1.wav",
  createdAt: "2026-01-01T10:00:00Z",
  expiresAt: null,
};
const cache: Prompt = {
  source: "cache",
  id: "c1",
  name: "cached text",
  language: "en",
  ttsText: "cached text",
  filePath: "/data/c1.wav",
  createdAt: "2026-01-02T10:00:00Z",
  expiresAt: "2026-02-02T10:00:00Z",
};
const noFile: Prompt = { source: "prompt", id: "p2", name: "draft", language: "en", ttsText: null, filePath: null };

let promptRows: Prompt[];
let tts: unknown;
const play = vi.fn<() => Promise<void>>();
const pause = vi.fn();
const wav = () => new File([new Uint8Array(2048)], "greeting.wav", { type: "audio/wav" });

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: FetchImpl;
const fetchMock = vi.fn((url: string, init?: RequestInit) => fetchImpl(url, init));
const audioResponse = () => new Response(new Uint8Array(128), { status: 200 });

beforeEach(() => {
  vi.clearAllMocks();
  promptRows = [manual, cache, noFile];
  tts = { ok: true, engine: "piper" };
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/prompts") return promptRows;
    if (path === "/api/v1/admin/tts/status") return tts;
    throw new Error(`unexpected GET ${path}`);
  });
  fetchImpl = async () => audioResponse();
  vi.stubGlobal("fetch", fetchMock);
  play.mockResolvedValue(undefined);
  window.HTMLMediaElement.prototype.play = play;
  window.HTMLMediaElement.prototype.pause = pause;
  URL.createObjectURL = vi.fn(() => "blob:prompt");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.lang = "";
});

const row = (name: string) => screen.getByText(name, { selector: "td" }).closest("tr") as HTMLElement;

async function openCreate() {
  await screen.findByText("welcome");
  await userEvent.click(screen.getByRole("button", { name: "common.create" }));
  return screen.findByRole("dialog");
}

describe("PromptsPage list", () => {
  it("lists manual prompts and cache entries with the right actions per source", async () => {
    renderPage(<PromptsPage />);
    expect(await screen.findByRole("heading", { name: "nav.prompts" })).toBeInTheDocument();

    const m = (await screen.findByText("welcome")).closest("tr") as HTMLElement;
    expect(within(m).getByText("prompts.typePrompt")).toBeInTheDocument();
    expect(within(m).getByText("yes")).toBeInTheDocument();
    // The full TTS text is the row's tooltip.
    expect(within(m).getByText("welcome")).toHaveAttribute("title", "Hoş geldiniz");
    // A manual prompt has no expiry.
    expect(m.querySelectorAll("td")[4]).toHaveTextContent("—");
    expect(within(m).getByRole("button", { name: "prompts.play" })).toBeInTheDocument();
    expect(within(m).getByRole("button", { name: "prompts.uploadReplace" })).toBeInTheDocument();
    expect(within(m).getByRole("button", { name: "prompts.generate" })).toBeEnabled();

    const c = row("cached text");
    expect(within(c).getByText("prompts.typeCache")).toHaveClass("badge-ok");
    expect(c.querySelectorAll("td")[4]).not.toHaveTextContent("—");
    expect(within(c).queryByRole("button", { name: "prompts.uploadReplace" })).toBeNull();
    expect(within(c).queryByRole("button", { name: "prompts.generate" })).toBeNull();

    const d = row("draft");
    expect(within(d).getByText("draft")).toHaveAttribute("title", "draft");
    expect(within(d).queryByRole("button", { name: "prompts.play" })).toBeNull();
    expect(within(d).getByRole("button", { name: "prompts.generate" })).toBeDisabled();
    // No dates at all fall back to a dash.
    expect(d.querySelectorAll("td")[3]).toHaveTextContent("—");

    expect(await screen.findByText("prompts.ttsReady")).toHaveClass("badge-ok");
  });

  it("shows a placeholder row when there are no prompts", async () => {
    promptRows = [];
    renderPage(<PromptsPage />);
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/prompts"));
    expect(await screen.findByText("—", { selector: "td" })).toHaveAttribute("colspan", "7");
  });

  it("shows an error with a retry instead of an empty table when the list cannot be loaded", async () => {
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/tts/status") return tts;
      if (fail) throw new Error("Internal error");
      return promptRows;
    });
    renderPage(<PromptsPage />);
    const alert = await screen.findByRole("alert");
    expect(screen.queryByRole("table")).toBeNull();
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("welcome")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a dash for dates the browser locale cannot format", async () => {
    // An invalid BCP 47 tag makes toLocaleString throw RangeError.
    document.documentElement.lang = "en_US";
    renderPage(<PromptsPage />);
    const m = (await screen.findByText("welcome")).closest("tr") as HTMLElement;
    expect(m.querySelectorAll("td")[3]).toHaveTextContent("—");
  });

  it("shows the TTS engine error, or offline when status is unknown", async () => {
    tts = { ok: false, error: "piper not running" };
    const first = renderPage(<PromptsPage />);
    expect(await screen.findByText("piper not running")).toHaveClass("badge-err");
    first.unmount();

    tts = { ok: false };
    renderPage(<PromptsPage />);
    expect(await screen.findByText("prompts.ttsOffline")).toHaveClass("badge-err");
  });
});

describe("PromptsPage create", () => {
  it("creates a TTS prompt in the chosen language and voice, then closes and refreshes", async () => {
    apiPost.mockResolvedValue({ id: "p9" });
    renderPage(<PromptsPage />);
    const dialog = await openCreate();

    await userEvent.type(within(dialog).getByPlaceholderText("prompts.name"), "after-hours");
    await chooseOption(within(dialog).getByRole("combobox", { name: "prompts.voice" }), "EMA (TR)");
    // EMA is TR-only, so switching to English falls back to the female voice.
    await chooseOption(within(dialog).getByRole("combobox", { name: "prompts.language" }), "langs.en");
    expect(within(dialog).getByRole("combobox", { name: "prompts.voice" })).toHaveTextContent("Female");
    await chooseOption(within(dialog).getByRole("combobox", { name: "prompts.voice" }), "Male");
    // Male exists in both languages, so switching back keeps it.
    await chooseOption(within(dialog).getByRole("combobox", { name: "prompts.language" }), "langs.tr");
    expect(within(dialog).getByRole("combobox", { name: "prompts.voice" })).toHaveTextContent("Male");
    await chooseOption(within(dialog).getByRole("combobox", { name: "prompts.language" }), "langs.en");

    await userEvent.type(within(dialog).getByRole("textbox", { name: "TTS text" }), "We are closed");
    const submit = within(dialog).getByRole("button", { name: "prompts.createAndSpeak" });
    const gets = apiGet.mock.calls.filter((c) => c[0] === "/api/v1/admin/prompts").length;
    await userEvent.click(submit);

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/prompts", {
        name: "after-hours",
        language: "en",
        ttsText: "We are closed",
        voice: "male",
        synthesize: true,
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("prompts.saved");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(apiGet.mock.calls.filter((c) => c[0] === "/api/v1/admin/prompts").length).toBeGreaterThan(gets),
    );

    // The form was reset for the next prompt.
    const again = await openCreate();
    expect(within(again).getByPlaceholderText("prompts.name")).toHaveValue("");
    expect(within(again).getByRole("textbox", { name: "TTS text" })).toHaveValue("");
  });

  it("refuses to submit without a name or a file", async () => {
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    await userEvent.type(within(dialog).getByPlaceholderText("prompts.name"), "   ");
    fireEvent.submit(dialog.querySelector("form") as HTMLFormElement);
    expect(toastError).toHaveBeenCalledWith("prompts.nameRequired");
    expect(apiPost).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "common.create" })).toBeInTheDocument();
  });

  it("refuses a prompt that has a name but neither text nor audio", async () => {
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    await userEvent.type(within(dialog).getByPlaceholderText("prompts.name"), "silent");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "TTS text" }), "   ");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));
    expect(toastError).toHaveBeenCalledWith("prompts.contentRequired");
    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("forgets the chosen file and the text when the dialog is dismissed", async () => {
    apiPost.mockResolvedValue({ id: "p9" });
    renderPage(<PromptsPage />);
    let dialog = await openCreate();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "TTS text" }), "old text");
    await userEvent.upload(dialog.querySelector('input[type="file"]') as HTMLInputElement, wav());
    expect(within(dialog).getByRole("button", { name: "prompts.createWithUpload" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    dialog = await openCreate();
    expect(within(dialog).queryByText(/greeting\.wav/)).toBeNull();
    expect(within(dialog).getByPlaceholderText("prompts.name")).toHaveValue("");
    expect(within(dialog).getByRole("textbox", { name: "TTS text" })).toHaveValue("");
    // The next prompt is a plain TTS one: nothing of the dismissed upload is sent.
    await userEvent.type(within(dialog).getByPlaceholderText("prompts.name"), "fresh");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "TTS text" }), "hello");
    await userEvent.click(within(dialog).getByRole("button", { name: "prompts.createAndSpeak" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/prompts", expect.objectContaining({ name: "fresh", ttsText: "hello" })));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the dialog open and toasts the error when saving fails", async () => {
    apiPost.mockRejectedValue(new Error("name taken"));
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    await userEvent.type(within(dialog).getByPlaceholderText("prompts.name"), "welcome");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "TTS text" }), "hi");
    await userEvent.click(within(dialog).getByRole("button", { name: "prompts.createAndSpeak" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("name taken"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(dialog).getByPlaceholderText("prompts.name")).toHaveValue("welcome");
  });

  it("ignores a second submit while the first save is still in flight", async () => {
    const gate = deferred();
    apiPost.mockReturnValue(gate.promise);
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    await userEvent.type(within(dialog).getByPlaceholderText("prompts.name"), "x");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "TTS text" }), "hi");
    const form = dialog.querySelector("form") as HTMLFormElement;
    fireEvent.submit(form);
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    fireEvent.submit(form);
    expect(apiPost).toHaveBeenCalledTimes(1);
    gate.resolve({});
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("uploads a file with the typed name, language and TTS text as multipart fields", async () => {
    fetchImpl = async () => new Response(JSON.stringify({ id: "p9" }), { status: 200 });
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    await userEvent.type(within(dialog).getByPlaceholderText("prompts.name"), "custom");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "TTS text" }), "transcript");
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, wav());

    // A typed name is not overwritten by the file name.
    expect(within(dialog).getByPlaceholderText("prompts.name")).toHaveValue("custom");
    expect(within(dialog).getByText(/greeting\.wav \(2 KB\)/)).toBeInTheDocument();
    // With a file attached the name is optional.
    expect(within(dialog).getByPlaceholderText("prompts.name")).not.toBeRequired();
    await userEvent.click(within(dialog).getByRole("button", { name: "prompts.createWithUpload" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/v1/admin/prompts/upload");
    expect(init).toMatchObject({ method: "POST", credentials: "include" });
    const fd = init!.body as FormData;
    expect(fd.get("name")).toBe("custom");
    expect(fd.get("language")).toBe("tr");
    expect(fd.get("ttsText")).toBe("transcript");
    expect((fd.get("file") as File).name).toBe("greeting.wav");
    // Fields precede the file so the server sees them with it.
    expect([...fd.keys()]).toEqual(["name", "language", "ttsText", "file"]);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("prompts.uploaded"));
  });

  it("names an upload after the file when the name field is cleared", async () => {
    fetchImpl = async () => new Response(JSON.stringify({ id: "p9" }), { status: 200 });
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, wav());
    const name = within(dialog).getByPlaceholderText("prompts.name");
    expect(name).toHaveValue("greeting");
    await userEvent.clear(name);
    await userEvent.click(within(dialog).getByRole("button", { name: "prompts.createWithUpload" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const fd = fetchMock.mock.calls[0]![1]!.body as FormData;
    expect(fd.get("name")).toBe("greeting");
    expect(fd.has("ttsText")).toBe(false);
  });

  it("clears an attached file and falls back to the plain create", async () => {
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, wav());
    await userEvent.click(within(dialog).getByRole("button", { name: "common.clear" }));
    expect(input.value).toBe("");
    expect(within(dialog).queryByText(/greeting\.wav/)).toBeNull();
    expect(within(dialog).getByRole("button", { name: "common.create" })).toBeInTheDocument();
  });

  it("surfaces the server error of a failed upload, or the status text without a body", async () => {
    fetchImpl = async () => new Response(JSON.stringify({ error: "unsupported codec" }), { status: 400 });
    renderPage(<PromptsPage />);
    let dialog = await openCreate();
    await userEvent.upload(dialog.querySelector('input[type="file"]') as HTMLInputElement, wav());
    await userEvent.click(within(dialog).getByRole("button", { name: "prompts.createWithUpload" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("unsupported codec"));

    fetchImpl = async () => new Response("<html>", { status: 502, statusText: "Bad Gateway" });
    dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "prompts.createWithUpload" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Bad Gateway"));
  });

  it("opens the file picker from a button labelled in the app's language", async () => {
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    const click = vi.spyOn(input, "click");
    await userEvent.click(within(dialog).getByRole("button", { name: "prompts.chooseFile" }));
    expect(click).toHaveBeenCalled();
  });

  it("deselecting the file in the picker drops the attachment", async () => {
    renderPage(<PromptsPage />);
    const dialog = await openCreate();
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, wav());
    fireEvent.change(input, { target: { files: [] } });
    expect(within(dialog).queryByText(/greeting\.wav/)).toBeNull();
  });
});

describe("PromptsPage row actions", () => {
  it("replaces a prompt's audio through its upload endpoint", async () => {
    fetchImpl = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    const hidden = document.querySelector('input[type="file"].hidden') as HTMLInputElement;
    const click = vi.spyOn(hidden, "click");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "prompts.uploadReplace" }));
    expect(click).toHaveBeenCalled();
    await userEvent.upload(hidden, wav());

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/v1/admin/prompts/p1/upload");
    expect([...(init!.body as FormData).keys()]).toEqual(["file"]);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("prompts.uploaded"));
  });

  it("does nothing when a replacement file arrives without a chosen row", async () => {
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    const hidden = document.querySelector('input[type="file"].hidden') as HTMLInputElement;
    await userEvent.upload(hidden, wav());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("toasts a failed replacement and blocks a second one while pending", async () => {
    const gate = deferred<Response>();
    fetchImpl = () => gate.promise;
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    const hidden = document.querySelector('input[type="file"].hidden') as HTMLInputElement;
    const btn = within(row("welcome")).getByRole("button", { name: "prompts.uploadReplace" });
    await userEvent.click(btn);
    await userEvent.upload(hidden, wav());
    await waitFor(() => expect(btn).toHaveAttribute("aria-busy", "true"));
    expect(hidden).toBeDisabled();
    // A change that still slips through while pending is ignored.
    fireEvent.change(hidden, { target: { files: [wav()] } });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    gate.resolve(new Response(JSON.stringify({ error: "too large" }), { status: 413 }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("too large"));
    expect(btn).not.toHaveAttribute("aria-busy");
  });

  it("toasts a failed TTS generation", async () => {
    apiPost.mockRejectedValue(new Error("tts offline"));
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "prompts.generate" }));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/prompts/p1/synthesize", {});
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("tts offline"));
  });

  it("marks generation pending on the row being synthesized", async () => {
    const gate = deferred();
    apiPost.mockReturnValue(gate.promise);
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    const btn = within(row("welcome")).getByRole("button", { name: "prompts.generate" });
    await userEvent.click(btn);
    await waitFor(() => expect(btn).toHaveAttribute("aria-busy", "true"));
    gate.resolve({});
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("prompts.synthesized"));
    expect(apiPost).toHaveBeenCalledTimes(1);
  });
});

describe("PromptsPage delete", () => {
  it("confirms before deleting a prompt and can be cancelled", async () => {
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "common.delete" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("prompts.deleteTitle")).toBeInTheDocument();
    expect(within(dialog).getByText("prompts.deleteConfirm")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("deletes a cache entry after confirmation and refreshes the list", async () => {
    apiDelete.mockResolvedValue({ ok: true });
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    await userEvent.click(within(row("cached text")).getByRole("button", { name: "common.delete" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("prompts.deleteCacheTitle")).toBeInTheDocument();
    promptRows = [manual, noFile];
    await userEvent.click(within(dialog).getByRole("button", { name: "common.delete" }));

    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/prompts/c1");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("prompts.deleted"));
    await waitFor(() => expect(screen.queryByText("cached text")).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the confirm open and locked while deleting, then toasts a failure", async () => {
    const gate = deferred();
    apiDelete.mockReturnValue(gate.promise);
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "common.delete" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.delete" }));
    expect(await within(dialog).findByRole("button", { name: "common.deleting" })).toBeDisabled();
    // Escape is ignored while the delete is in flight.
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    // The row's delete button is pending and ignores clicks.
    const rowBtn = within(row("welcome")).getByRole("button", { name: "common.delete", hidden: true });
    expect(rowBtn).toHaveAttribute("aria-busy", "true");

    gate.reject(new Error("in use by flow"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("in use by flow"));
    expect(apiDelete).toHaveBeenCalledTimes(1);
    // Once idle, Escape dismisses the confirm.
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("PromptsPage playback", () => {
  it("streams a prompt, toggles pause/resume, and reacts to media events", async () => {
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    const audio = document.querySelector("audio") as HTMLAudioElement;
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "prompts.play" }));

    expect(fetchMock).toHaveBeenCalledWith("/api/v1/admin/prompts/p1/stream", { credentials: "include" });
    const pauseBtn = await within(row("welcome")).findByRole("button", { name: "prompts.pause" });
    expect(audio.src).toBe("blob:prompt");
    expect(play).toHaveBeenCalledTimes(1);

    await userEvent.click(pauseBtn);
    expect(pause).toHaveBeenCalled();
    const resume = await within(row("welcome")).findByRole("button", { name: "prompts.play" });
    await userEvent.click(resume);
    // Resume replays the loaded blob without refetching.
    await within(row("welcome")).findByRole("button", { name: "prompts.pause" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledTimes(2);

    fireEvent.ended(audio);
    expect(await within(row("welcome")).findByRole("button", { name: "prompts.play" })).toBeInTheDocument();
    fireEvent.play(audio);
    expect(await within(row("welcome")).findByRole("button", { name: "prompts.pause" })).toBeInTheDocument();
    fireEvent.pause(audio);
    expect(await within(row("welcome")).findByRole("button", { name: "prompts.play" })).toBeInTheDocument();
  });

  it("toasts when resuming playback is refused", async () => {
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "prompts.play" }));
    await userEvent.click(await within(row("welcome")).findByRole("button", { name: "prompts.pause" }));
    play.mockRejectedValueOnce(new Error("NotAllowedError"));
    await userEvent.click(await within(row("welcome")).findByRole("button", { name: "prompts.play" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Playback failed: NotAllowedError"));
  });

  it("switches to another prompt, revoking the previous blob", async () => {
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "prompts.play" }));
    await within(row("welcome")).findByRole("button", { name: "prompts.pause" });
    await userEvent.click(within(row("cached text")).getByRole("button", { name: "prompts.play" }));

    expect(fetchMock).toHaveBeenLastCalledWith("/api/v1/admin/prompts/c1/stream", { credentials: "include" });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:prompt");
    await within(row("cached text")).findByRole("button", { name: "prompts.pause" });
    expect(within(row("welcome")).getByRole("button", { name: "prompts.play" })).toBeInTheDocument();
  });

  it.each([
    ["the server error", () => new Response(JSON.stringify({ error: "No audio" }), { status: 404 }), "No audio"],
    ["the HTTP status", () => new Response("oops", { status: 500 }), "HTTP 500"],
    ["an empty file", () => new Response(new Uint8Array(10), { status: 200 }), "Audio file is empty"],
  ])("toasts %s when a stream fails", async (_label, response, message) => {
    fetchImpl = async () => response();
    renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "prompts.play" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(`Playback failed: ${message}`));
    expect(within(row("welcome")).getByRole("button", { name: "prompts.play" })).toBeInTheDocument();
  });

  it("stops playback when the playing prompt is deleted, and revokes on unmount", async () => {
    apiDelete.mockResolvedValue({ ok: true });
    const { unmount } = renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "prompts.play" }));
    await within(row("welcome")).findByRole("button", { name: "prompts.pause" });
    pause.mockClear();

    // Deleting another row leaves playback alone.
    await userEvent.click(within(row("draft")).getByRole("button", { name: "common.delete" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/prompts/p2"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(pause).not.toHaveBeenCalled();

    await userEvent.click(within(row("welcome")).getByRole("button", { name: "common.delete" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/prompts/p1"));
    await waitFor(() => expect(pause).toHaveBeenCalled());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:prompt");

    // Play again, then unmount: the live blob is released.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(within(row("cached text")).getByRole("button", { name: "prompts.play" }));
    await within(row("cached text")).findByRole("button", { name: "prompts.pause" });
    vi.mocked(URL.revokeObjectURL).mockClear();
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:prompt");
  });
});

describe("PromptsPage per-row pending guards", () => {
  const second: Prompt = { ...manual, id: "p3", name: "goodbye", ttsText: "Hoşça kalın", filePath: null };

  it("lets another row replace its audio while one replacement is pending", async () => {
    promptRows = [manual, second];
    fetchImpl = () => new Promise(() => undefined);
    renderPage(<PromptsPage />);
    await screen.findByText("goodbye");
    const hidden = document.querySelector('input[type="file"].hidden') as HTMLInputElement;
    const click = vi.spyOn(hidden, "click");
    const btn = within(row("welcome")).getByRole("button", { name: "prompts.uploadReplace" });
    await userEvent.click(btn);
    await userEvent.upload(hidden, wav());
    await waitFor(() => expect(btn).toBeDisabled());
    click.mockClear();

    // The pending row's handler refuses a second pick; the other row still opens the picker.
    invokeClick(btn);
    expect(click).not.toHaveBeenCalled();
    invokeClick(within(row("goodbye")).getByRole("button", { name: "prompts.uploadReplace" }));
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("synthesizes another row while one generation is pending, never the same row twice", async () => {
    promptRows = [manual, second];
    apiPost.mockReturnValue(new Promise(() => undefined));
    renderPage(<PromptsPage />);
    await screen.findByText("goodbye");
    const btn = within(row("welcome")).getByRole("button", { name: "prompts.generate" });
    await userEvent.click(btn);
    await waitFor(() => expect(btn).toBeDisabled());

    invokeClick(btn);
    expect(apiPost).toHaveBeenCalledTimes(1);
    await userEvent.click(within(row("goodbye")).getByRole("button", { name: "prompts.generate" }));
    expect(apiPost).toHaveBeenCalledTimes(2);
    expect(apiPost).toHaveBeenLastCalledWith("/api/v1/admin/prompts/p3/synthesize", {});
  });

  it("keeps the confirm on the row being deleted, while another row can still be picked", async () => {
    promptRows = [manual, second];
    const gate = deferred();
    apiDelete.mockReturnValueOnce(gate.promise).mockResolvedValue({ ok: true });
    renderPage(<PromptsPage />);
    await screen.findByText("goodbye");
    await userEvent.click(within(row("welcome")).getByRole("button", { name: "common.delete" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.delete" }));
    const rowBtn = within(row("welcome")).getByRole("button", { name: "common.delete", hidden: true });
    await waitFor(() => expect(rowBtn).toBeDisabled());

    invokeClick(rowBtn);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(apiDelete).toHaveBeenCalledTimes(1);
    // Another row's delete is not blocked by this one: the confirm now targets it.
    invokeClick(within(row("goodbye")).getByRole("button", { name: "common.delete", hidden: true }));
    gate.reject(new Error("in use by flow"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("in use by flow"));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(apiDelete).toHaveBeenLastCalledWith("/api/v1/admin/prompts/p3"));
  });

  it("ignores a play click that lands after the page is gone", async () => {
    const { unmount } = renderPage(<PromptsPage />);
    await screen.findByText("welcome");
    const onClick = reactHandler(within(row("welcome")).getByRole("button", { name: "prompts.play" }), "onClick");
    unmount();
    await onClick({});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});
