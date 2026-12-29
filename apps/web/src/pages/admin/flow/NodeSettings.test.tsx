import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiGet = vi.fn();
const apiPost = vi.fn();
vi.mock("../../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
  },
}));

import type { FlowNodeData } from "./FlowNodes";
import { NodeSettings, type NodeSettingsContext } from "./NodeSettings";

const ctx: NodeSettingsContext = {
  prompts: [{ id: "p1", name: "Welcome WAV" }],
  mohClasses: [{ id: "m1", name: "jazz" }],
  queues: [{ id: "q1", number: "800", name: "Sales" }],
  extensions: [{ id: "e1", number: "201", name: "Ali" }],
  schedules: [{ id: "s1", name: "Office hours" }],
  flows: [
    { id: "f1", name: "This flow" },
    { id: "f2", name: "Billing" },
  ],
  currentFlowId: "f1",
};

/** Holds node data like the designer does, so each patch re-renders the form. */
function setup(initial: FlowNodeData, context: NodeSettingsContext = ctx) {
  const patches: Array<Partial<FlowNodeData>> = [];
  const state = { data: initial };
  function Harness() {
    const [data, setData] = useState<FlowNodeData>(initial);
    return (
      <NodeSettings
        data={data}
        patch={(p) => {
          patches.push(p);
          state.data = { ...state.data, ...p };
          setData((d) => ({ ...d, ...p }));
        }}
        ctx={context}
      />
    );
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  return { patches, state };
}

/** The <label> wrapping a settings field, found by its visible title. */
function field(title: string): HTMLElement {
  const label = screen.getAllByText(title).map((el) => el.closest("label")).find(Boolean);
  if (!label) throw new Error(`no field ${title}`);
  return label as HTMLElement;
}

function input(title: string): HTMLInputElement {
  const el = field(title).querySelector("input, textarea");
  if (!el) throw new Error(`no input in ${title}`);
  return el as HTMLInputElement;
}

/** Segmented options; the active one can pick up its field label as its name. */
function radio(name: string): HTMLElement {
  const el = screen.getAllByRole("radio").find((r) => r.textContent?.startsWith(name));
  if (!el) throw new Error(`no radio ${name}`);
  return el;
}

async function choose(title: string, option: string) {
  await userEvent.click(within(field(title)).getByRole("combobox"));
  await userEvent.click(await screen.findByRole("option", { name: option }));
}

beforeEach(() => {
  vi.clearAllMocks();
  apiGet.mockResolvedValue([]);
});

describe("NodeSettings common section", () => {
  it("edits the map label and lists the node's exits", () => {
    const { state } = setup({ flowType: "condition", label: "Is VIP" });
    const label = input("Label");
    expect(label.value).toBe("Is VIP");
    expect(label.placeholder).toBe("Condition");
    fireEvent.change(label, { target: { value: "VIP check" } });
    expect(state.data.label).toBe("VIP check");
    const hint = screen.getByText("Map exits:").closest("p")!;
    expect(hint).toHaveTextContent("Map exits: true, false");
  });

  it("says terminal nodes have no exits", () => {
    setup({ flowType: "hangup" });
    expect(screen.getByText("This node ends the path — no exits to wire on the map.")).toBeInTheDocument();
    expect(screen.getByText("Ends the call immediately. No exits.")).toBeInTheDocument();
  });

  it("explains the start node's variables", () => {
    setup({ flowType: "start" });
    expect(screen.getByText("No extra options — this is the entry point.")).toBeInTheDocument();
    expect(screen.getByText("caller")).toBeInTheDocument();
    expect(input("Label").value).toBe("");
  });
});

describe("speech (announce / tts)", () => {
  it("edits text, saved prompt, language and voice", async () => {
    const { state } = setup({ flowType: "announce", text: "Hi", language: "en", gender: "default" });
    const text = within(field("Text")).getByRole("textbox") as HTMLTextAreaElement;
    expect(text.value).toBe("Hi");
    fireEvent.change(text, { target: { value: "Hello $caller" } });
    expect(state.data.text).toBe("Hello $caller");

    await choose("Or play saved prompt (WAV)", "Welcome WAV");
    expect(state.data.promptId).toBe("p1");
    await choose("Or play saved prompt (WAV)", "— synthesize text above —");
    // Clearing the prompt removes it rather than saving an empty id.
    expect(state.data.promptId).toBeUndefined();

    await userEvent.click(radio("Turkish"));
    expect(state.data.language).toBe("tr");
    await userEvent.click(screen.getByRole("combobox", { name: "Voice" }));
    await userEvent.click(await screen.findByRole("option", { name: "EMA (TR)" }));
    expect(state.data.gender).toBe("ema-lightning");
  });

  it("falls back to the prompt field and legacy voice for display", () => {
    setup({ flowType: "tts", prompt: "Legacy prompt", voice: "male" });
    expect((within(field("Text")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Legacy prompt");
    expect(screen.getByRole("combobox", { name: "Voice" })).toHaveTextContent("Male");
    expect(radio("English")).toHaveAttribute("data-state", "on");
  });

  it("resets a Turkish-only voice to the default when the language switches to English", async () => {
    const { state } = setup({ flowType: "announce", text: "x", language: "tr", gender: "ema-lightning" });
    await userEvent.click(radio("English"));
    expect(state.data).toMatchObject({ language: "en", gender: "default" });
    expect(screen.getByRole("combobox", { name: "Voice" })).toHaveTextContent("System default");
  });

  it("keeps a voice the new language also supports, and custom voices", async () => {
    const a = setup({ flowType: "announce", text: "x", language: "tr", gender: "male" });
    await userEvent.click(radio("English"));
    expect(a.patches.at(-1)).toEqual({ language: "en" });
  });

  it("does not touch a custom voice name on language change", async () => {
    const { patches } = setup({ flowType: "announce", text: "x", language: "tr", gender: "tr-TR-AhmetNeural" });
    await userEvent.click(radio("English"));
    expect(patches.at(-1)).toEqual({ language: "en" });
  });
});

describe("speech defaults", () => {
  it("shows an empty text box and the system default voice for a bare node", () => {
    setup({ flowType: "announce" });
    expect((within(field("Text")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByRole("combobox", { name: "Voice" })).toHaveTextContent("System default");
  });

  it("shows the system default voice for a bare menu", () => {
    setup({ flowType: "menu" });
    expect(screen.getByRole("combobox", { name: "Voice" })).toHaveTextContent("System default");
    expect((within(field("Menu text")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });
});

describe("menu", () => {
  it("toggles keys in keypad order and never leaves the menu without a key", async () => {
    const { state, patches } = setup({ flowType: "menu", digits: ["1", "2"], language: "en" });
    const key = (d: string) => screen.getByRole("button", { name: d });
    await userEvent.click(key("#"));
    await userEvent.click(key("0"));
    await userEvent.click(key("9"));
    expect(state.data.digits).toEqual(["1", "2", "9", "0", "#"]);
    for (const d of ["1", "2", "9", "0", "#"]) await userEvent.click(key(d));
    // Unchecking the last key keeps "1" so the menu still has an exit.
    expect(patches.at(-1)).toEqual({ digits: ["1"] });
    expect(screen.getByText("Map exits:").closest("p")).toHaveTextContent("1, timeout, invalid");
  });

  it("shows the default keypad when no keys are stored", () => {
    setup({ flowType: "menu" });
    expect(screen.getByText("Map exits:").closest("p")).toHaveTextContent("1, 2, 3, 4, 5, 0, timeout, invalid");
  });

  it("edits prompt, voice and clamps collection numbers", async () => {
    const { state } = setup({ flowType: "menu", text: "old text", language: "tr", gender: "ema-lightning" });
    const prompt = within(field("Menu text")).getByRole("textbox") as HTMLTextAreaElement;
    expect(prompt.value).toBe("old text");
    fireEvent.change(prompt, { target: { value: "Press 1" } });
    expect(state.data.prompt).toBe("Press 1");

    await userEvent.click(radio("English"));
    expect(state.data.gender).toBe("default");
    await userEvent.click(screen.getByRole("combobox", { name: "Voice" }));
    await userEvent.click(await screen.findByRole("option", { name: "Female" }));
    expect(state.data.gender).toBe("female");

    expect(input("Max digits").value).toBe("1");
    fireEvent.change(input("Max digits"), { target: { value: "99" } });
    expect(state.data.maxDigits).toBe(12);
    fireEvent.change(input("Max digits"), { target: { value: "" } });
    expect(state.data.maxDigits).toBe(1);

    expect(input("Retries").value).toBe("2");
    fireEvent.change(input("Retries"), { target: { value: "9" } });
    expect(state.data.retries).toBe(5);
    fireEvent.change(input("Retries"), { target: { value: "-1" } });
    expect(state.data.retries).toBe(0);
    fireEvent.change(input("Retries"), { target: { value: "3" } });
    fireEvent.change(input("Retries"), { target: { value: "" } });
    expect(state.data.retries).toBe(0);

    expect(input("Timeout (ms)").value).toBe("12000");
    fireEvent.change(input("Timeout (ms)"), { target: { value: "10" } });
    expect(state.data.timeoutMs).toBe(1000);
    fireEvent.change(input("Timeout (ms)"), { target: { value: "" } });
    expect(state.data.timeoutMs).toBe(12000);
  });
});

describe("get_key", () => {
  it("keeps the variable name to word characters and shows how to use it", () => {
    const { state } = setup({ flowType: "get_key", name: "pin" });
    expect(screen.getByText(/Elsewhere write \$pin \(or \{\{pin\}\}\)/)).toBeInTheDocument();
    fireEvent.change(input("Variable name"), { target: { value: "order-id!" } });
    expect(state.data.name).toBe("orderid");
    fireEvent.change(input("Variable name"), { target: { value: "" } });
    expect(screen.getByText(/Elsewhere write \$pin/)).toBeInTheDocument();
  });

  it("reads a legacy variable field and the text prompt", () => {
    setup({ flowType: "get_key", variable: "code", text: "Enter code" });
    expect(input("Variable name").value).toBe("code");
    expect((within(field("Prompt text")).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Enter code");
  });

  it("defaults the variable to pin and edits prompt, voice and limits", async () => {
    const { state } = setup({ flowType: "get_key" });
    expect(input("Variable name").value).toBe("pin");
    fireEvent.change(within(field("Prompt text")).getByRole("textbox"), { target: { value: "PIN?" } });
    expect(state.data.prompt).toBe("PIN?");
    await userEvent.click(radio("Turkish"));
    expect(state.data.language).toBe("tr");
    await userEvent.click(screen.getByRole("combobox", { name: "Voice" }));
    await userEvent.click(await screen.findByRole("option", { name: "Male" }));
    expect(state.data.gender).toBe("male");

    expect(input("Max digits").value).toBe("4");
    fireEvent.change(input("Max digits"), { target: { value: "30" } });
    expect(state.data.maxDigits).toBe(24);
    fireEvent.change(input("Max digits"), { target: { value: "" } });
    expect(state.data.maxDigits).toBe(4);
    expect(input("Min digits").value).toBe("1");
    fireEvent.change(input("Min digits"), { target: { value: "50" } });
    expect(state.data.minDigits).toBe(24);
    fireEvent.change(input("Min digits"), { target: { value: "" } });
    expect(state.data.minDigits).toBe(0);
    expect(input("Timeout (ms)").value).toBe("12000");
    fireEvent.change(input("Timeout (ms)"), { target: { value: "5" } });
    expect(state.data.timeoutMs).toBe(1000);
    fireEvent.change(input("Timeout (ms)"), { target: { value: "" } });
    expect(state.data.timeoutMs).toBe(12000);
  });
});

describe("condition", () => {
  it("edits variable, operator and value with operator-specific hints", async () => {
    const { state } = setup({ flowType: "condition" });
    expect(input("Variable").placeholder).toBe("caller");
    expect(screen.getByText("e.g. caller, agent, http_status")).toBeInTheDocument();
    fireEvent.change(input("Variable"), { target: { value: "agent" } });
    expect(state.data.variable).toBe("agent");
    fireEvent.change(input("Value"), { target: { value: "101" } });
    expect(state.data.value).toBe("101");
    expect(input("Value").placeholder).toBe("");

    await choose("Operator", "area code");
    expect(state.data.op).toBe("area_code");
    expect(screen.getByText("Leave empty to use caller / DID")).toBeInTheDocument();
    expect(input("Value").placeholder).toBe("e.g. 212");

    await choose("Operator", "country code");
    expect(input("Value").placeholder).toBe("e.g. 90 or TR");
    expect(screen.getByText("Leave empty to use caller / DID")).toBeInTheDocument();

    await choose("Operator", "matches regex");
    expect(input("Value").placeholder).toBe("^55");

    await choose("Operator", "is empty");
    expect(state.data.op).toBe("empty");
    // "is empty" takes no value.
    expect(screen.queryByText("Value")).toBeNull();
  });
});

describe("set_var", () => {
  it("edits name and value", () => {
    const { state } = setup({ flowType: "set_var", name: "a", value: "1" });
    expect(input("Name").value).toBe("a");
    fireEvent.change(input("Name"), { target: { value: "agent" } });
    fireEvent.change(input("Value"), { target: { value: "$caller" } });
    expect(state.data).toMatchObject({ name: "agent", value: "$caller" });
  });

  it("shows empty fields when unset", () => {
    setup({ flowType: "set_var" });
    expect(input("Name").value).toBe("");
    expect(input("Value").value).toBe("");
  });
});

describe("wait", () => {
  it("clamps seconds to 1–600 and picks hold music", async () => {
    const { state } = setup({ flowType: "wait" });
    expect(input("Seconds (1–600)").value).toBe("5");
    fireEvent.change(input("Seconds (1–600)"), { target: { value: "900" } });
    expect(state.data.seconds).toBe(600);
    fireEvent.change(input("Seconds (1–600)"), { target: { value: "0" } });
    expect(state.data.seconds).toBe(1);
    fireEvent.change(input("Seconds (1–600)"), { target: { value: "30" } });
    expect(state.data.seconds).toBe(30);

    expect(within(field("While waiting")).getByRole("combobox")).toHaveTextContent("Silence");
    await choose("While waiting", "Hold music: jazz");
    expect(state.data.moh).toBe("jazz");
    await choose("While waiting", "Hold music (default)");
    expect(state.data.moh).toBe("default");
    await choose("While waiting", "Silence");
    expect(state.data.moh).toBe("");
  });
});

describe("language", () => {
  it("switches the language without touching voices", async () => {
    const { patches } = setup({ flowType: "language" });
    expect(radio("English")).toHaveAttribute("data-state", "on");
    await userEvent.click(radio("Turkish"));
    expect(patches).toEqual([{ language: "tr" }]);
  });
});

describe("time_condition", () => {
  it("picks a schedule", async () => {
    const { state } = setup({ flowType: "time_condition" });
    expect(within(field("Schedule")).getByRole("combobox")).toHaveTextContent("— select schedule —");
    await choose("Schedule", "Office hours");
    expect(state.data.scheduleId).toBe("s1");
  });
});

describe("directory", () => {
  it("edits language and clamps timeout and max digits", async () => {
    const { state } = setup({ flowType: "directory" });
    await userEvent.click(radio("Turkish"));
    expect(state.data.language).toBe("tr");
    expect(input("First-digit timeout (ms)").value).toBe("10000");
    fireEvent.change(input("First-digit timeout (ms)"), { target: { value: "100" } });
    expect(state.data.timeoutMs).toBe(3000);
    fireEvent.change(input("First-digit timeout (ms)"), { target: { value: "99999" } });
    expect(state.data.timeoutMs).toBe(60000);
    fireEvent.change(input("First-digit timeout (ms)"), { target: { value: "" } });
    expect(state.data.timeoutMs).toBe(10000);
    expect(input("Max digits").value).toBe("8");
    fireEvent.change(input("Max digits"), { target: { value: "40" } });
    expect(state.data.maxDigits).toBe(12);
    fireEvent.change(input("Max digits"), { target: { value: "" } });
    expect(state.data.maxDigits).toBe(8);
  });
});

describe("subflow", () => {
  it("lists other flows only, never the one being edited", async () => {
    const { state } = setup({ flowType: "subflow" });
    await userEvent.click(within(field("Flow")).getByRole("combobox"));
    expect(screen.queryByRole("option", { name: "This flow" })).toBeNull();
    await userEvent.click(await screen.findByRole("option", { name: "Billing" }));
    expect(state.data.flowId).toBe("f2");
  });
});

describe("transfer", () => {
  it("rings an extension with a clamped timeout and dial-status exits", async () => {
    apiGet.mockImplementation(async (path: string) =>
      path === "/api/v1/admin/extensions" ? [{ id: "e1", number: "201", name: "Ali" }] : [],
    );
    const { state } = setup({ flowType: "transfer", ringSeconds: 45 });
    expect(screen.getByText("Map exits:").closest("p")).toHaveTextContent("noanswer, busy, chanunavail");
    expect(input("Ring timeout (seconds)").value).toBe("45");
    fireEvent.change(input("Ring timeout (seconds)"), { target: { value: "1" } });
    expect(state.data.timeout).toBe(5);
    fireEvent.change(input("Ring timeout (seconds)"), { target: { value: "500" } });
    expect(state.data.timeout).toBe(120);
    fireEvent.change(input("Ring timeout (seconds)"), { target: { value: "" } });
    expect(state.data.timeout).toBe(30);

    const target = await screen.findByRole("combobox", { name: "Target" });
    await userEvent.click(target);
    await userEvent.click(await screen.findByRole("option", { name: "201 — Ali" }));
    expect(state.data).toMatchObject({ destType: "extension", destId: "201" });
  });

  it("leaves the flow immediately for other destinations", async () => {
    const { state } = setup({ flowType: "transfer", destType: "extension", destId: "201" });
    await userEvent.click(screen.getByRole("combobox", { name: "Type" }));
    await userEvent.click(await screen.findByRole("option", { name: "External number" }));
    expect(state.data.destType).toBe("external");
    expect(screen.queryByText("Ring timeout (seconds)")).toBeNull();
    expect(
      screen.getByText("Non-extension destinations leave the flow immediately (no dial-status exits)."),
    ).toBeInTheDocument();
    expect(screen.getByText("This node ends the path — no exits to wire on the map.")).toBeInTheDocument();
  });
});

describe("queue", () => {
  it("stores both queue id and number, and clamps priority", async () => {
    const { state } = setup({ flowType: "queue" });
    await choose("Queue", "800 — Sales");
    expect(state.data).toMatchObject({ queueId: "q1", queueNumber: "800" });
    await choose("Queue", "— select queue —");
    expect(state.data).toMatchObject({ queueId: undefined, queueNumber: "" });

    expect(input("Priority (0–99)").value).toBe("0");
    fireEvent.change(input("Priority (0–99)"), { target: { value: "150" } });
    expect(state.data.priority).toBe(99);
    fireEvent.change(input("Priority (0–99)"), { target: { value: "" } });
    expect(state.data.priority).toBe(0);
  });

  it("shows a queue stored by id only", () => {
    setup({ flowType: "queue", queueId: "800" });
    expect(within(field("Queue")).getByRole("combobox")).toHaveTextContent("800 — Sales");
  });
});

describe("voicemail", () => {
  it("writes the mailbox to both extension fields", async () => {
    const { state } = setup({ flowType: "voicemail" });
    await choose("Extension", "201 — Ali");
    expect(state.data).toMatchObject({ extension: "201", extensionId: "201" });
  });

  it("shows a legacy extensionId", () => {
    setup({ flowType: "voicemail", extensionId: "201" });
    expect(within(field("Extension")).getByRole("combobox")).toHaveTextContent("201 — Ali");
  });
});

describe("api", () => {
  it("delegates to the API settings without the generic exit hint", () => {
    setup({ flowType: "api", method: "GET" });
    // The API form prints its own success/error exit hint once.
    expect(screen.getAllByText("Map exits:")).toHaveLength(1);
    expect(radio("GET")).toHaveAttribute("data-state", "on");
  });
});
