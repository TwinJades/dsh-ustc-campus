import React from 'react';

function Svg({ size = 20, children, ...props }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function CampusCapIcon({ size = 22 }) {
  return (
    <Svg size={size}>
      <path d="M3 9l9-5 9 5-9 5-9-5z" />
      <path d="M6 11v5.5c3 2.8 9 2.8 12 0V11" />
      <path d="M21 9v7" />
    </Svg>
  );
}

export function CalendarIcon({ size = 20 }) {
  return (
    <Svg size={size}>
      <rect x="3" y="4" width="18" height="17" rx="3" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </Svg>
  );
}

export function NewspaperIcon({ size = 20 }) {
  return (
    <Svg size={size}>
      <path d="M4 5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5z" />
      <path d="M18 8h2a2 2 0 0 1 2 2v8a3 3 0 0 1-3 3h-1" />
      <path d="M8 8h6M8 12h6M8 16h4" />
    </Svg>
  );
}

export function ServicesIcon({ size = 20 }) {
  return (
    <Svg size={size}>
      <rect x="3" y="3" width="8" height="8" rx="2" />
      <rect x="13" y="3" width="8" height="8" rx="2" />
      <rect x="3" y="13" width="8" height="8" rx="2" />
      <rect x="13" y="13" width="8" height="8" rx="2" />
    </Svg>
  );
}

export function AccountIcon({ size = 20 }) {
  return (
    <Svg size={size}>
      <circle cx="12" cy="8" r="4" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </Svg>
  );
}

// GitHub Octicons mark-github-16; see docs/third_party/octicons-mark-github-LICENSE.
export function GitHubIcon({ size = 18 }) {
  return (
    <Svg size={size} viewBox="0 0 16 16" fill="currentColor" stroke="none">
      <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" />
    </Svg>
  );
}

export function QQIcon({ size = 18 }) {
  return (
    <Svg size={size} fill="currentColor" stroke="none">
      <path d="M12 2.5c-3.5 0-5.7 3-5.7 6.6v1.2c-.9 1.2-1.9 3-2.3 4.8-.3 1.5.4 2.3 1.3 1.7l1.2-1a6.8 6.8 0 0 0 1.1 2.3c-1.3.4-2.4 1.2-2.4 2.1 0 1.1 2.9 1.4 4.5 1.2.8-.1 1.5-.3 2.3-.7.8.4 1.5.6 2.3.7 1.6.2 4.5-.1 4.5-1.2 0-.9-1.1-1.7-2.4-2.1a6.8 6.8 0 0 0 1.1-2.3l1.2 1c.9.6 1.6-.2 1.3-1.7-.4-1.8-1.4-3.6-2.3-4.8V9.1c0-3.6-2.2-6.6-5.7-6.6Zm-1.6 5.8a.7.9 0 1 1-1.4 0 .7.9 0 1 1 1.4 0Zm4.6 0a.7.9 0 1 1-1.4 0 .7.9 0 1 1 1.4 0ZM8.5 11c1 .4 2.2.6 3.5.6s2.5-.2 3.5-.6v1.6c-1 .4-2.2.6-3.5.6s-2.5-.2-3.5-.6V11Z" fillRule="evenodd" />
    </Svg>
  );
}

export function SettingsIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="m9.9 3-.7 2.5-1.7 1-2.5-.6-2.1 3.6L4.7 11v2L2.9 14.5 5 18.1l2.5-.6 1.7 1 .7 2.5h4.2l.7-2.5 1.7-1 2.5.6 2.1-3.6-1.8-1.5v-2l1.8-1.5L19 5.9l-2.5.6-1.7-1-.7-2.5z" />
      <circle cx="12" cy="12" r="3" />
    </Svg>
  );
}

export function PlusIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function ChevronLeftIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M15 18l-6-6 6-6" />
    </Svg>
  );
}

export function ChevronRightIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M9 18l6-6-6-6" />
    </Svg>
  );
}

export function ChevronDownIcon({ size = 16 }) {
  return (
    <Svg size={size}>
      <path d="M6 9l6 6 6-6" />
    </Svg>
  );
}

export function RefreshIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </Svg>
  );
}

export function MoreVertIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <circle cx="12" cy="5" r="1.2" fill="currentColor" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" />
      <circle cx="12" cy="19" r="1.2" fill="currentColor" />
    </Svg>
  );
}

export function SearchIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </Svg>
  );
}

export function CloseIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M18 6L6 18M6 6l12 12" />
    </Svg>
  );
}

export function CheckIcon({ size = 16 }) {
  return (
    <Svg size={size}>
      <path d="M5 12l5 5L20 7" />
    </Svg>
  );
}

export function ExternalLinkIcon({ size = 15 }) {
  return (
    <Svg size={size}>
      <path d="M15 3h6v6" />
      <path d="M10 14L21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </Svg>
  );
}

export function BookmarkIcon({ size = 16, filled = false }) {
  return (
    <Svg size={size}>
      <path
        d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </Svg>
  );
}

export function ThumbUpIcon({ size = 16 }) {
  return (
    <Svg size={size}>
      <path d="M7 10v11M3 10h4v11H3z" />
      <path d="M7 10l4-7a2 2 0 0 1 3 1.7V9h5a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.8 20H7" />
    </Svg>
  );
}

export function ThumbDownIcon({ size = 16 }) {
  return (
    <Svg size={size}>
      <path d="M17 14V3M21 14h-4V3h4z" />
      <path d="M17 14l-4 7a2 2 0 0 1-3-1.7V15H5a2 2 0 0 1-2-2.3l1.2-7A2 2 0 0 1 6.2 4H17" />
    </Svg>
  );
}

export function TuneIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
    </Svg>
  );
}

export function RssIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16" />
      <circle cx="5" cy="19" r="1" fill="currentColor" />
    </Svg>
  );
}

export function BusIcon({ size = 20 }) {
  return (
    <Svg size={size}>
      <rect x="4" y="3" width="16" height="15" rx="3" />
      <path d="M4 11h16M7 18v2M17 18v2" />
      <circle cx="8" cy="14.5" r="1" fill="currentColor" />
      <circle cx="16" cy="14.5" r="1" fill="currentColor" />
    </Svg>
  );
}

export function GradeIcon({ size = 20 }) {
  return (
    <Svg size={size}>
      <path d="M4 19h16M7 16V9M12 16V5M17 16v-4" />
    </Svg>
  );
}

export function SwapIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M7 16V4M7 4L3 8M7 4l4 4M17 8v12M17 20l4-4M17 20l-4-4" />
    </Svg>
  );
}

export function NoteIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M5 3h14a2 2 0 0 1 2 2v9l-5 5H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M16 14v5M16 14h5" />
    </Svg>
  );
}

export function TaskCheckIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <path d="M8 12l3 3 5-6" />
    </Svg>
  );
}

export function TrashIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3" />
    </Svg>
  );
}

export function UploadIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="M17 8l-5-5-5 5M12 3v12" />
    </Svg>
  );
}

export function InfoIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-4M12 8h.01" />
    </Svg>
  );
}

export function SparkleIcon({ size = 16 }) {
  return (
    <Svg size={size}>
      <path d="M12 3l1.8 4.6L18.5 9l-4.7 1.4L12 15l-1.8-4.6L5.5 9l4.7-1.4L12 3z" />
    </Svg>
  );
}

export function PluginsIcon({ size = 20 }) {
  return (
    <Svg size={size}>
      <path d="M14.5 4a2 2 0 0 1 2 2v2H19a2 2 0 0 1 2 2v3h-2a2 2 0 0 0 0 4h2v2a2 2 0 0 1-2 2h-3v-2a2 2 0 0 0-4 0v2H6a2 2 0 0 1-2-2v-3h2a2 2 0 0 0 0-4H4V8a2 2 0 0 1 2-2h2.5V4a2 2 0 0 1 2-2h4z" />
    </Svg>
  );
}

export function CopyIcon({ size = 16 }) {
  return (
    <Svg size={size}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Svg>
  );
}

export function DownloadIcon({ size = 16 }) {
  return (
    <Svg size={size}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="M7 10l5 5 5-5M12 15V3" />
    </Svg>
  );
}
