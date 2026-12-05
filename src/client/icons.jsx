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

export function SunIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </Svg>
  );
}

export function MoonIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z" />
    </Svg>
  );
}

export function MonitorIcon({ size = 18 }) {
  return (
    <Svg size={size}>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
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
