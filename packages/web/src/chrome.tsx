import { MainMenu } from "@excalidraw/excalidraw";
import { createContext, useContext } from "react";
import type { Theme } from "./canvas";
import { Icon } from "./icons";

export type Chrome = {
  disabled: boolean;
  /** A task is being placed or written. */
  armed: boolean;
  queueOpen: boolean;
  libraryOpen: boolean;
  marking: boolean;
  pending: number;
  working: boolean;
  grid: boolean;
  theme: Theme;
  onMagicPen: () => void;
  onQueue: () => void;
  onLibrary: () => void;
  onInsertionMark: () => void;
  onGrid: () => void;
  onTheme: () => void;
};

/** Excalidraw renders these controls, so their state can't arrive through props. */
export const ChromeContext = createContext<Chrome | undefined>(undefined);

export function TopRight() {
  const chrome = useContext(ChromeContext);
  if (!chrome) return null;
  const { disabled, armed, queueOpen, libraryOpen, pending, working } = chrome;
  return (
    <div className="tools">
      <div className="tool-group">
        <button
          type="button"
          className="tool"
          aria-label="Magic Pen"
          aria-keyshortcuts="Shift+M"
          title="Magic Pen — Shift+M"
          aria-pressed={armed}
          disabled={disabled}
          onClick={chrome.onMagicPen}
        >
          <Icon name="wand" />
        </button>
        <button
          type="button"
          className="tool tool-queue"
          aria-label={pending ? `AI tasks, ${pending} pending` : "AI tasks"}
          title="AI tasks"
          aria-expanded={queueOpen}
          data-working={working || undefined}
          disabled={disabled}
          onClick={chrome.onQueue}
        >
          {pending ? <span className="tool-count">{pending}</span> : <Icon name="list" />}
        </button>
      </div>
      <div className="tool-group">
        <button
          type="button"
          className="tool"
          aria-label="Library"
          title="Library"
          aria-expanded={libraryOpen}
          disabled={disabled}
          onClick={chrome.onLibrary}
        >
          <Icon name="library" />
        </button>
        <button
          type="button"
          className="tool"
          aria-label="Set insertion mark"
          aria-keyshortcuts="Shift+I"
          title="Set insertion mark (Shift+I)"
          aria-pressed={chrome.marking}
          disabled={disabled}
          onClick={chrome.onInsertionMark}
        >
          <Icon name="target" />
        </button>
      </div>
    </div>
  );
}

/** Replaces Excalidraw's menu, which links to its own accounts and communities. */
export function CanvasMenu() {
  const chrome = useContext(ChromeContext);
  const dark = chrome?.theme === "dark";
  return (
    <MainMenu>
      <MainMenu.DefaultItems.SaveAsImage />
      <MainMenu.DefaultItems.SearchMenu />
      <MainMenu.Separator />
      <MainMenu.Item icon={<Icon name="grid" />} onSelect={() => chrome?.onGrid()}>
        {chrome?.grid ? "Hide grid" : "Show grid"}
      </MainMenu.Item>
      <MainMenu.Item
        icon={<Icon name={dark ? "sun" : "moon"} />}
        onSelect={() => chrome?.onTheme()}
      >
        {dark ? "Light mode" : "Dark mode"}
      </MainMenu.Item>
      <MainMenu.Separator />
      <MainMenu.DefaultItems.ChangeCanvasBackground />
    </MainMenu>
  );
}
