import React, { lazy, Suspense, useState } from "react";
import { Outlet } from "react-router-dom";
import Navbar from "./navbar";

// Lazy, because ChatbotPanel pulls in the whole react-markdown/remark-gfm
// pipeline (unified + micromark + mdast, ~440 KiB of source) to render the
// assistant's markdown replies. Statically imported here, that landed in the
// eager shared chunk on *every* player-facing route — downloaded and parsed by
// every visitor, while only the ones who actually open the chat ever use it.
const ChatbotPanel = lazy(() => import("@/components/chatbot/chatbotpanel"));

export default function AppLayout() {
  const [chatOpen, setChatOpen] = useState(false);
  // Separate from chatOpen and deliberately one-way: it goes true on the first
  // toggle and never back to false. The panel owns the conversation state
  // (messages/input/sending live in ChatbotPanel), and it was previously always
  // mounted — so history survived closing and reopening the panel. Unmounting on
  // close would reset the conversation, a behavior change. Gating the *first*
  // mount is what keeps the chunk out of the initial load; keeping it mounted
  // afterwards is what preserves the existing behavior exactly.
  const [chatEverOpened, setChatEverOpened] = useState(false);

  const toggleChat = () => {
    setChatEverOpened(true);
    setChatOpen((v) => !v);
  };

  return (
    <div className="min-h-screen flex flex-col">
      <div className="fixed inset-0 pointer-events-none border-2 border-primary/45 shadow-[inset_0_0_50px_hsl(72_100%_50%/0.06)] z-[60]" />
      <Navbar onToggleChat={toggleChat} />
      <main className="flex-1">
        <Outlet />
      </main>

      {/* Navbar's chat icon is the only entry point now — a second floating
          launcher button for the same panel was redundant and has been removed. */}
      {chatEverOpened && (
        // fallback={null} on purpose: the panel is an overlay that slides in over
        // the page, so there's no layout slot to hold open while its chunk loads.
        // A spinner would appear in the corner and then be replaced by the panel's
        // own entry animation.
        <Suspense fallback={null}>
          <ChatbotPanel open={chatOpen} onClose={() => setChatOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}