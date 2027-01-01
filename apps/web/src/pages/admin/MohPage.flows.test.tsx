import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Music-on-hold page flows: class list, create with duplicate-name guard,
 * class delete (row and dialog), per-class file dialog with upload, playback
 * and file delete. `api`, `sonner`, `fetch` and the media element are mocked.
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
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: vi.fn(),
  },
}));

import { MohPage, uploadErrorText } from "./MohPage";
import { deferred, renderPage } from "./admin-flows.helpers";
import { reactHandler } from "./admin-cov.test-utils";

type Moh = { id: string; name: string; files: unknown };

let classes: Moh[];
const play = vi.fn<() => Promise<void>>();
const pause = vi.fn();
const load = vi.fn();
type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: FetchImpl;
const fetchMock = vi.fn((url: string, init?: RequestInit) => fetchImpl(url, init));
const audioResponse = () => new Response(new Uint8Array(128), { status: 200 });
const mp3 = () => new File([new Uint8Array(64)], "song.mp3", { type: "audio/mpeg" });

beforeEach(() => {
  vi.clearAllMocks();
  classes = [
    { id: "m1", name: "Jazz", files: ["a.wav", "b c.wav"] },
    { id: "m2", name: "Empty", files: [] },
    { id: "m3", name: "Broken", files: null },
  ];
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/moh") return classes;
    throw new Error(`unexpected GET ${path}`);
  });
  fetchImpl = async () => audioResponse();
  vi.stubGlobal("fetch", fetchMock);
  play.mockResolvedValue(undefined);
  window.HTMLMediaElement.prototype.play = play;
  window.HTMLMediaElement.prototype.pause = pause;
  window.HTMLMediaElement.prototype.load = load;
  URL.createObjectURL = vi.fn(() => "blob:moh");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const classRow = (name: string) =>
  screen.getByText(name, { selector: "td" }).closest("tr") as HTMLElement;

async function openClass(name: string) {
  await screen.findByText(name, { selector: "td" });
  await userEvent.click(within(classRow(name)).getByRole("button", { name: "Edit" }));
  return screen.findByRole("dialog");
}

const fileRow = (dialog: HTMLElement, f: string) =>
  within(dialog).getByText(f).closest("tr") as HTMLElement;

/** Click a file's trash button and confirm the question that follows. */
async function deleteFile(dialog: HTMLElement, f: string) {
  await userEvent.click(within(fileRow(dialog, f)).getByRole("button", { name: "Delete" }));
  const confirm = await screen.findByRole("alertdialog");
  expect(confirm).toHaveTextContent(f);
  expect(apiDelete).not.toHaveBeenCalled();
  await userEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
}

describe("MohPage list", () => {
  it("lists classes with their file counts", async () => {
    renderPage(<MohPage />);
    expect(await screen.findByRole("heading", { name: "Music on Hold" })).toBeInTheDocument();
    await screen.findByText("Jazz");
    expect(within(classRow("Jazz")).getByText("2")).toBeInTheDocument();
    expect(within(classRow("Empty")).getByText("0")).toBeInTheDocument();
    // A non-array files column counts as empty instead of crashing.
    expect(within(classRow("Broken")).getByText("0")).toBeInTheDocument();
  });

  it("shows the empty state", async () => {
    classes = [];
    renderPage(<MohPage />);
    expect(await screen.findByText("No MOH classes yet.")).toBeInTheDocument();
  });

  it("shows an error with a retry instead of the empty state when the list cannot be loaded", async () => {
    apiGet.mockRejectedValueOnce(new Error("Internal error"));
    renderPage(<MohPage />);
    const alert = await screen.findByRole("alert");
    expect(screen.queryByText("No MOH classes yet.")).toBeNull();
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Jazz")).toBeInTheDocument();
  });
});

describe("MohPage create", () => {
  async function openForm() {
    await screen.findByText("Jazz");
    await userEvent.click(screen.getByRole("button", { name: "New MOH class" }));
    return screen.findByRole("dialog");
  }

  it("creates a class with the trimmed name and an empty file list", async () => {
    apiPost.mockResolvedValue({ id: "m9" });
    renderPage(<MohPage />);
    const dialog = await openForm();
    await userEvent.type(within(dialog).getByPlaceholderText("Class name"), "  Lounge  ");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create class" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/moh", { name: "Lounge", files: [] }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("MOH class created");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "New MOH class" }));
    expect(within(await screen.findByRole("dialog")).getByPlaceholderText("Class name")).toHaveValue("");
  });

  it.each(["jazz", " JAZZ ", "Default"])("blocks the taken name %j", async (taken) => {
    renderPage(<MohPage />);
    const dialog = await openForm();
    await userEvent.type(within(dialog).getByPlaceholderText("Class name"), taken);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("A class with this name already exists");
    expect(within(dialog).getByRole("button", { name: "Create class" })).toBeDisabled();
    fireEvent.submit(dialog.querySelector("form") as HTMLFormElement);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("keeps Create disabled for a blank name", async () => {
    renderPage(<MohPage />);
    const dialog = await openForm();
    await userEvent.type(within(dialog).getByPlaceholderText("Class name"), "   ");
    expect(within(dialog).getByRole("button", { name: "Create class" })).toBeDisabled();
    expect(within(dialog).queryByRole("alert")).toBeNull();
    fireEvent.submit(dialog.querySelector("form") as HTMLFormElement);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("toasts a failed create and ignores a resubmit while one is pending", async () => {
    const gate = deferred();
    apiPost.mockReturnValue(gate.promise);
    renderPage(<MohPage />);
    const dialog = await openForm();
    await userEvent.type(within(dialog).getByPlaceholderText("Class name"), "Rock");
    const form = dialog.querySelector("form") as HTMLFormElement;
    fireEvent.submit(form);
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    fireEvent.submit(form);
    expect(apiPost).toHaveBeenCalledTimes(1);
    gate.reject(new Error("disk full"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("disk full"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

describe("MohPage class delete", () => {
  it("deletes a class from its row after confirmation", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<MohPage />);
    await screen.findByText("Jazz");
    await userEvent.click(within(classRow("Empty")).getByRole("button", { name: "Delete class" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent("Delete hold music class “Empty” and its files?");
    classes = classes.filter((c) => c.id !== "m2");
    await userEvent.click(within(confirm).getByRole("button", { name: "Delete class" }));

    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/moh/m2");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Removed"));
    await waitFor(() => expect(screen.queryByText("Empty")).toBeNull());
  });

  it("cancels the confirmation without deleting", async () => {
    renderPage(<MohPage />);
    await screen.findByText("Jazz");
    await userEvent.click(within(classRow("Jazz")).getByRole("button", { name: "Delete class" }));
    const confirm = await screen.findByRole("alertdialog");
    await userEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("toasts the server reason when a class is still in use", async () => {
    apiDelete.mockRejectedValue(new Error("Used by queue 800"));
    renderPage(<MohPage />);
    await screen.findByText("Jazz");
    await userEvent.click(within(classRow("Jazz")).getByRole("button", { name: "Delete class" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete class" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Used by queue 800"));
  });

  it("locks every delete-class button while one delete is pending", async () => {
    const gate = deferred();
    apiDelete.mockReturnValue(gate.promise);
    renderPage(<MohPage />);
    await screen.findByText("Jazz");
    await userEvent.click(within(classRow("Jazz")).getByRole("button", { name: "Delete class" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete class" }));
    await waitFor(() =>
      expect(within(classRow("Empty")).getByRole("button", { name: "Delete class" })).toBeDisabled(),
    );
    gate.resolve({});
    await waitFor(() =>
      expect(within(classRow("Empty")).getByRole("button", { name: "Delete class" })).toBeEnabled(),
    );
  });

  it("deletes from the class dialog header and stops a track of that class (regression)", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" }));
    await within(fileRow(dialog, "a.wav")).findByRole("button", { name: "Pause playback" });
    pause.mockClear();

    await userEvent.click(within(dialog).getAllByRole("button", { name: "Delete class" })[0]!);
    classes = classes.filter((c) => c.id !== "m1");
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete class" }));

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/moh/m1"));
    // The deleted class's audio must not keep playing.
    await waitFor(() => expect(pause).toHaveBeenCalled());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:moh");
    expect((document.querySelector("audio") as HTMLAudioElement).hasAttribute("src")).toBe(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("leaves playback alone when a different class is deleted", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" }));
    await within(fileRow(dialog, "a.wav")).findByRole("button", { name: "Pause playback" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    pause.mockClear();

    await userEvent.click(within(classRow("Empty")).getByRole("button", { name: "Delete class" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete class" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Removed"));
    expect(pause).not.toHaveBeenCalled();
  });
});

describe("MohPage class dialog", () => {
  it("shows a no-files note for an empty class and closes on Escape", async () => {
    renderPage(<MohPage />);
    const dialog = await openClass("Empty");
    expect(within(dialog).getByRole("heading", { name: "Empty" })).toBeInTheDocument();
    expect(within(dialog).getByText("No files yet.")).toBeInTheDocument();
    // The first Escape dismisses the tooltip of the auto-focused header button.
    await userEvent.keyboard("{Escape}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("treats a non-array file list as no files", async () => {
    renderPage(<MohPage />);
    const dialog = await openClass("Broken");
    expect(within(dialog).getByText("No files yet.")).toBeInTheDocument();
  });

  it("reports a converted upload and refreshes the class", async () => {
    fetchImpl = async () => new Response(JSON.stringify({ file: "song.wav", converted: true }), { status: 200 });
    renderPage(<MohPage />);
    const dialog = await openClass("Empty");
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    const click = vi.spyOn(input, "click");
    await userEvent.click(within(dialog).getByRole("button", { name: "Upload" }));
    expect(click).toHaveBeenCalled();
    const gets = apiGet.mock.calls.length;
    await userEvent.upload(input, mp3());

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/v1/admin/moh/m2/upload");
    expect(init).toMatchObject({ method: "POST", credentials: "include" });
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith("Uploaded and converted to 8 kHz WAV: song.wav"),
    );
    await waitFor(() => expect(apiGet.mock.calls.length).toBeGreaterThan(gets));
  });

  it("falls back to the local file name and the status text", async () => {
    fetchImpl = async () => new Response("not json", { status: 200 });
    renderPage(<MohPage />);
    const dialog = await openClass("Empty");
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, mp3());
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Uploaded song.mp3"));

    fetchImpl = async () => new Response("<html>", { status: 413, statusText: "Payload Too Large" });
    await userEvent.upload(input, mp3());
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Payload Too Large"));
  });

  it("never shows converter output or server paths for a file that is not audio", async () => {
    const ffmpeg =
      "ffmpeg version 6.1 Copyright (c) 2000-2023\n  libavutil 58. 29.100\n/data/asterisk/moh/Empty/.upload-1-song.bin: Invalid data found when processing input";
    fetchImpl = async () => new Response(JSON.stringify({ error: ffmpeg.slice(-500) }), { status: 400 });
    renderPage(<MohPage />);
    const dialog = await openClass("Empty");
    await userEvent.upload(dialog.querySelector('input[type="file"]') as HTMLInputElement, mp3());
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("This file is not usable audio"));
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it("keeps a short server sentence and replaces anything technical", () => {
    expect(uploadErrorText("File is larger than 40 MB")).toBe("File is larger than 40 MB");
    expect(uploadErrorText("Unsupported audio format without ffmpeg. Upload WAV, or install ffmpeg in the API image (MP3/OGG/M4A).")).toBe(
      "This file is not usable audio",
    );
    expect(uploadErrorText("File too small. Try another one.")).toBe("File too small.");
    expect(uploadErrorText("/data/asterisk/moh/x/.upload-1.bin: Invalid data found")).toBe("This file is not usable audio");
    expect(uploadErrorText("C:\\moh\\x.bin: Invalid data")).toBe("This file is not usable audio");
    expect(uploadErrorText("x".repeat(200))).toBe("This file is not usable audio");
    expect(uploadErrorText("  ")).toBe("This file is not usable audio");
  });

  it("shows the upload as pending and ignores clicks and empty picks meanwhile", async () => {
    const gate = deferred<Response>();
    fetchImpl = () => gate.promise;
    renderPage(<MohPage />);
    const dialog = await openClass("Empty");
    const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [] } });
    expect(fetchMock).not.toHaveBeenCalled();

    await userEvent.upload(input, mp3());
    const btn = within(dialog).getByRole("button", { name: "Upload" });
    await waitFor(() => expect(btn).toBeDisabled());
    const click = vi.spyOn(input, "click");
    fireEvent.click(btn);
    expect(click).not.toHaveBeenCalled();

    gate.resolve(new Response(JSON.stringify({ file: "song.wav" }), { status: 200 }));
    await waitFor(() => expect(btn).toBeEnabled());
  });
});

describe("MohPage playback", () => {
  it("streams a file, toggles pause/resume, and follows media events", async () => {
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    const audio = document.querySelector("audio") as HTMLAudioElement;
    await userEvent.click(within(fileRow(dialog, "b c.wav")).getByRole("button", { name: "Play" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/admin/moh/m1/files/b%20c.wav/stream", {
      credentials: "include",
    });
    const pauseBtn = await within(fileRow(dialog, "b c.wav")).findByRole("button", { name: "Pause playback" });
    expect(audio.src).toBe("blob:moh");

    await userEvent.click(pauseBtn);
    expect(pause).toHaveBeenCalled();
    await userEvent.click(await within(fileRow(dialog, "b c.wav")).findByRole("button", { name: "Play" }));
    await within(fileRow(dialog, "b c.wav")).findByRole("button", { name: "Pause playback" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.ended(audio);
    await within(fileRow(dialog, "b c.wav")).findByRole("button", { name: "Play" });
    fireEvent.play(audio);
    await within(fileRow(dialog, "b c.wav")).findByRole("button", { name: "Pause playback" });
    fireEvent.pause(audio);
    await within(fileRow(dialog, "b c.wav")).findByRole("button", { name: "Play" });
  });

  it("toasts a refused resume", async () => {
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" }));
    await userEvent.click(await within(fileRow(dialog, "a.wav")).findByRole("button", { name: "Pause playback" }));
    play.mockRejectedValueOnce(new Error("NotAllowedError"));
    await userEvent.click(await within(fileRow(dialog, "a.wav")).findByRole("button", { name: "Play" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Playback failed: NotAllowedError"));
  });

  it("switches between files, releasing the previous blob", async () => {
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" }));
    await within(fileRow(dialog, "a.wav")).findByRole("button", { name: "Pause playback" });
    await userEvent.click(within(fileRow(dialog, "b c.wav")).getByRole("button", { name: "Play" }));
    await within(fileRow(dialog, "b c.wav")).findByRole("button", { name: "Pause playback" });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:moh");
    expect(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" })).toBeInTheDocument();
  });

  it.each([
    ["the server error", () => new Response(JSON.stringify({ error: "File missing" }), { status: 404 }), "File missing"],
    ["the HTTP status", () => new Response("x", { status: 503 }), "HTTP 503"],
    ["an empty file", () => new Response(new Uint8Array(8), { status: 200 }), "Audio file is empty"],
  ])("toasts %s when streaming fails", async (_l, response, message) => {
    fetchImpl = async () => response();
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(`Playback failed: ${message}`));
    expect(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" })).toBeInTheDocument();
  });

  it("revokes the live blob on unmount", async () => {
    const { unmount } = renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" }));
    await within(fileRow(dialog, "a.wav")).findByRole("button", { name: "Pause playback" });
    vi.mocked(URL.revokeObjectURL).mockClear();
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:moh");
  });
});

describe("MohPage file delete", () => {
  it("stops the file that is playing before deleting it", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "b c.wav")).getByRole("button", { name: "Play" }));
    await within(fileRow(dialog, "b c.wav")).findByRole("button", { name: "Pause playback" });
    await deleteFile(dialog, "b c.wav");

    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/moh/m1/files/b%20c.wav");
    expect(load).toHaveBeenCalled();
    expect((document.querySelector("audio") as HTMLAudioElement).hasAttribute("src")).toBe(false);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Removed"));
  });

  it("does not stop another file's playback", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" }));
    await within(fileRow(dialog, "a.wav")).findByRole("button", { name: "Pause playback" });
    await deleteFile(dialog, "b c.wav");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Removed"));
    expect(load).not.toHaveBeenCalled();
    expect(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Pause playback" })).toBeInTheDocument();
  });

  it("keeps the file when the delete question is cancelled", async () => {
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("alertdialog");
    await userEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("toasts the plain error message when a file delete fails (regression)", async () => {
    apiDelete.mockRejectedValue(new Error("Permission denied"));
    renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await deleteFile(dialog, "a.wav");
    // Previously String(e) leaked an "Error: " prefix into the toast.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Permission denied"));
  });
});

describe("MohPage playback after unmount", () => {
  it("ignores play and pause clicks that land after the page is gone", async () => {
    const { unmount } = renderPage(<MohPage />);
    const dialog = await openClass("Jazz");
    await userEvent.click(within(fileRow(dialog, "a.wav")).getByRole("button", { name: "Play" }));
    const pauseClick = reactHandler(
      await within(fileRow(dialog, "a.wav")).findByRole("button", { name: "Pause playback" }),
      "onClick",
    );
    const otherClick = reactHandler(within(fileRow(dialog, "b c.wav")).getByRole("button", { name: "Play" }), "onClick");
    fetchMock.mockClear();
    pause.mockClear();
    unmount();

    // Same file: the toggle finds no media element and does nothing.
    pauseClick({});
    // Another file: no stream is fetched for a page that no longer exists.
    otherClick({});
    await Promise.resolve();
    expect(pause).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});
