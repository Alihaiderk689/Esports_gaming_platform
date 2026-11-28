import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import AppLayout from "./applayout";

// Guards the lazy-mount contract in applayout.jsx. ChatbotPanel is React.lazy'd
// because it pulls in the whole react-markdown/remark-gfm pipeline (unified +
// micromark + mdast) — statically imported, that sat in the eager shared chunk
// on every player-facing route (~50 kB gzip) for a panel most visitors never
// open.
//
// The subtle part, and the reason this file exists: the panel owns the
// conversation state (messages/input/sending are useState inside
// chatbotpanel.jsx), and before it was lazy it was *always* mounted, so history
// survived closing and reopening. So the gate has to be "has it ever been
// opened", not "is it open" — the tempting simplification to
// `{chatOpen && <ChatbotPanel ... />}` keeps the bundle win but silently wipes
// the conversation every time the panel is closed, with nothing else failing.
// test_state_survives_close_and_reopen below is what catches that.

const { panelRenders } = vi.hoisted(() => ({ panelRenders: vi.fn() }));

// Stands in for the real panel. Holds component-local state on purpose: if
// AppLayout ever unmounts it on close, `sent` resets and the reopen assertion
// fails — which is exactly the regression being guarded against.
vi.mock("@/components/chatbot/chatbotpanel", async () => {
  const { useState } = await vi.importActual("react");

  // Named (and capitalised) rather than an inline arrow so eslint's
  // react-hooks/rules-of-hooks recognises it as a component and allows useState.
  function MockChatbotPanel({ open, onClose }) {
    panelRenders();
    const [sent, setSent] = useState(0);
    return (
      <div data-testid="panel" data-open={String(open)}>
        <button onClick={() => setSent((n) => n + 1)}>send message</button>
        <button onClick={onClose}>close panel</button>
        <span data-testid="sent-count">{sent}</span>
      </div>
    );
  }

  return { default: MockChatbotPanel };
});

// The real navbar reaches for the auth context and the API; this test only cares
// that it can fire AppLayout's chat toggle.
vi.mock("./navbar", () => ({
  default: ({ onToggleChat }) => <button onClick={onToggleChat}>toggle chat</button>,
}));

function renderLayout() {
  return render(
    <MemoryRouter>
      <AppLayout />
    </MemoryRouter>,
  );
}

const toggleChat = () => fireEvent.click(screen.getByText("toggle chat"));
const panel = () => screen.getByTestId("panel");

async function openChat() {
  toggleChat();
  await waitFor(() => expect(screen.getByTestId("panel")).toBeInTheDocument());
}

describe("AppLayout chatbot lazy mounting", () => {
  beforeEach(() => {
    panelRenders.mockClear();
  });

  it("does not mount the chatbot panel on initial render", () => {
    renderLayout();

    // Nothing rendered it, so Suspense never resolved the lazy import either —
    // which is what keeps the markdown pipeline out of the initial page load.
    expect(screen.queryByTestId("panel")).not.toBeInTheDocument();
    expect(panelRenders).not.toHaveBeenCalled();
  });

  it("mounts the panel open the first time the navbar toggle is used", async () => {
    renderLayout();
    await openChat();

    expect(panel().dataset.open).toBe("true");
  });

  it("keeps the panel mounted, and its state intact, across a close and reopen", async () => {
    renderLayout();
    await openChat();

    fireEvent.click(screen.getByText("send message"));
    expect(screen.getByTestId("sent-count")).toHaveTextContent("1");

    // Closing hides the panel (the real one renders nothing when `open` is
    // false) but must not unmount it.
    fireEvent.click(screen.getByText("close panel"));
    expect(panel().dataset.open).toBe("false");
    expect(panel()).toBeInTheDocument();

    toggleChat();
    expect(panel().dataset.open).toBe("true");
    expect(screen.getByTestId("sent-count")).toHaveTextContent("1");
  });

  it("closes again from the navbar toggle", async () => {
    renderLayout();
    await openChat();

    toggleChat();

    expect(panel().dataset.open).toBe("false");
  });
});
