const paths = {
  agent: "M4 8h12v8H4zM10 8V4.5M8.5 4.5h3M8 11.5v1M12 11.5v1M2 11v2M18 11v2",
  alert:
    "M10 6.5v4M10 13.5v.01M8.6 3.3 2.4 14a1.6 1.6 0 0 0 1.4 2.4h12.4a1.6 1.6 0 0 0 1.4-2.4L11.4 3.3a1.6 1.6 0 0 0-2.8 0Z",
  board: "M3.5 4.5h13v9h-13zM10 13.5v3M7 16.5h6",
  check: "m4.5 10.5 3.5 3.5 7.5-8",
  chevron: "m8 5.5 4.5 4.5L8 14.5",
  clock: "M10 6v4l2.5 1.5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z",
  close: "m5.5 5.5 9 9m0-9-9 9",
  comment: "M3.5 5.5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9l-3.5 3v-3a2 2 0 0 1-2-2z",
  diagram: "M7 3.5h6v4H7zM2.5 12.5h5v4h-5zM12.5 12.5h5v4h-5zM10 7.5V10M5 12.5V10h10v2.5",
  folder:
    "M2.5 6a1.5 1.5 0 0 1 1.5-1.5h3.5l2 2H16A1.5 1.5 0 0 1 17.5 8v6a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 14z",
  more: "M5 10h.01M10 10h.01M15 10h.01",
  plus: "M10 4.5v11M4.5 10h11",
  retry: "M15.5 8A6 6 0 1 0 16 11.5M15.8 4v4h-4",
  search: "m13 13 3.5 3.5M14.5 9a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Z",
  send: "M17 3 9 11M17 3l-5 14-3-6-6-3z",
  sidebar: "M3 4.5h14v11H3zM8 4.5v11",
  target: "M10 2.5v3M10 14.5v3M2.5 10h3M14.5 10h3M14.5 10a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z",
  trash: "M4 6h12M8 6V4h4v2M5.5 6l.7 10h7.6l.7-10M8.5 9v4M11.5 9v4",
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
