const paths = {
  agent:
    "M5 7.5h10a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 14V9A1.5 1.5 0 0 1 5 7.5ZM10 7.5V4M7.5 11v1M12.5 11v1",
  alert:
    "M10 6.5v4M10 13.5v.01M8.6 3.3 2.4 14a1.6 1.6 0 0 0 1.4 2.4h12.4a1.6 1.6 0 0 0 1.4-2.4L11.4 3.3a1.6 1.6 0 0 0-2.8 0Z",
  board: "M3.5 4.5h13v9h-13zM10 13.5v3M7 16.5h6",
  check: "m4.5 10.5 3.5 3.5 7.5-8",
  chevron: "m8 5.5 4.5 4.5L8 14.5",
  close: "m5.5 5.5 9 9m0-9-9 9",
  comment: "M3.5 5.5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9l-3.5 3v-3a2 2 0 0 1-2-2z",
  external: "M8 4.5H4.5v11h11V12M11 3.5h5.5V9M16.5 3.5 9.5 10.5",
  folder:
    "M2.5 6a1.5 1.5 0 0 1 1.5-1.5h3.5l2 2H16A1.5 1.5 0 0 1 17.5 8v6a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 14z",
  frame: "M6 2.5v15M14 2.5v15M2.5 6h15M2.5 14h15",
  grid: "M3.5 3.5h13v13h-13zM3.5 7.8h13M3.5 12.2h13M7.8 3.5v13M12.2 3.5v13",
  library: "M4 3.5h3v13H4zM7 3.5h3v13H7zM11.4 4.6l2.9-.8 3 12-2.9.8z",
  link: "M8.3 11.7a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L9.5 4.8m2.2 3.5a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 0 0 5.7 5.7l1.6-1.6",
  list: "M7.5 5.5h9M7.5 10h9M7.5 14.5h9M3.5 5.5h.01M3.5 10h.01M3.5 14.5h.01",
  mic: "M8 4a2 2 0 0 1 4 0v5a2 2 0 0 1-4 0zM5 8v1a5 5 0 0 0 10 0V8m-5 6v3m-2.5 0h5",
  moon: "M16.5 11.8A7 7 0 0 1 8.2 3.5a7 7 0 1 0 8.3 8.3Z",
  more: "M5 10h.01M10 10h.01M15 10h.01",
  plus: "M10 4.5v11M4.5 10h11",
  reference: "M5.5 3.5h9v13L10 13l-4.5 3.5z",
  retry: "M15.5 8A6 6 0 1 0 16 11.5M15.8 4v4h-4",
  search: "m13 13 3.5 3.5M14.5 9a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Z",
  send: "M10 16V4.5M5 9.5l5-5 5 5",
  spark: "M10 3c.6 4.2 2.8 6.4 7 7-4.2.6-6.4 2.8-7 7-.6-4.2-2.8-6.4-7-7 4.2-.6 6.4-2.8 7-7Z",
  spinner: "M10 3a7 7 0 1 1-7 7",
  stop: "M6 6h8v8H6z",
  target: "M16.5 10a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM10 1.5v4m0 9v4M1.5 10h4m9 0h4",
  sun: "M13.2 10a3.2 3.2 0 1 1-6.4 0 3.2 3.2 0 0 1 6.4 0ZM10 2.5v1.2M10 16.3v1.2M2.5 10h1.2M16.3 10h1.2M4.7 4.7l.8.8M14.5 14.5l.8.8M15.3 4.7l-.8.8M5.5 14.5l-.8.8",
  undo: "M7.5 4 4 7.5 7.5 11M4 7.5h8a4 4 0 0 1 0 8H8.5",
  wand: "m3.5 16.5 8-8M9.8 6.8l3.4 3.4M14.5 2.5c.3 1.9 1.1 2.7 3 3-1.9.3-2.7 1.1-3 3-.3-1.9-1.1-2.7-3-3 1.9-.3 2.7-1.1 3-3ZM6 3v3M4.5 4.5h3M15.5 12.5v3M14 14h3",
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg
      className="icon"
      viewBox="0 0 20 20"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "more" ? 2.5 : 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
