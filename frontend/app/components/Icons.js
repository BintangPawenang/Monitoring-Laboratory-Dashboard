export function Icon({ name, size = 18 }) {
  const props = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: "2",
    strokeLinecap: "round",
    strokeLinejoin: "round",
    className: "iconSvg",
    "aria-hidden": "true"
  };

  switch (name) {
    case "grid":
      return (
        <span className="icon">
          <svg {...props}>
            <rect x="3" y="3" width="7" height="7" rx="1" />
            <rect x="14" y="3" width="7" height="7" rx="1" />
            <rect x="14" y="14" width="7" height="7" rx="1" />
            <rect x="3" y="14" width="7" height="7" rx="1" />
          </svg>
        </span>
      );
    case "database":
      return (
        <span className="icon">
          <svg {...props}>
            <ellipse cx="12" cy="5" rx="9" ry="3" />
            <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
            <path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3" />
          </svg>
        </span>
      );
    case "table":
      return (
        <span className="icon">
          <svg {...props}>
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M3 10h18" />
            <path d="M9 4v16" />
          </svg>
        </span>
      );
    case "plug":
      return (
        <span className="icon">
          <svg {...props}>
            <path d="M12 22v-5" />
            <path d="M9 8V2" />
            <path d="M15 8V2" />
            <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
          </svg>
        </span>
      );
    case "users":
      return (
        <span className="icon">
          <svg {...props}>
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
          </svg>
        </span>
      );
    case "activity":
      return (
        <span className="icon">
          <svg {...props}>
            <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
          </svg>
        </span>
      );
    case "search":
      return (
        <span className="icon">
          <svg {...props}>
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
        </span>
      );
    case "refresh":
      return (
        <span className="icon">
          <svg {...props}>
            <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
            <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
            <path d="M16 16h5v5" />
          </svg>
        </span>
      );
    case "shield":
      return (
        <span className="icon">
          <svg {...props}>
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
          </svg>
        </span>
      );
    case "logout":
      return (
        <span className="icon">
          <svg {...props}>
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
            <polyline points="16 17 21 12 16 7" />
            <line x1="21" y1="12" x2="9" y2="12" />
          </svg>
        </span>
      );
    case "chevron":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </span>
      );
    case "server":
      return (
        <span className="icon">
          <svg {...props}>
            <rect x="2" y="2" width="20" height="8" rx="2" ry="2" />
            <rect x="2" y="14" width="20" height="8" rx="2" ry="2" />
            <line x1="6" y1="6" x2="6.01" y2="6" />
            <line x1="6" y1="18" x2="6.01" y2="18" />
          </svg>
        </span>
      );
    case "alert":
      return (
        <span className="icon">
          <svg {...props}>
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </span>
      );
    case "key":
      return (
        <span className="icon">
          <svg {...props}>
            <circle cx="7.5" cy="15.5" r="5.5" />
            <path d="m21 2-9.6 9.6" />
            <path d="m15.5 7.5 3 3L22 7l-3-3" />
          </svg>
        </span>
      );
    case "sortAsc":
      return (
        <span className="icon">
          <svg {...props} width={14} height={14}>
            <path d="m18 15-6-6-6 6" />
          </svg>
        </span>
      );
    case "sortDesc":
      return (
        <span className="icon">
          <svg {...props} width={14} height={14}>
            <path d="m6 9 6 6 6-6" />
          </svg>
        </span>
      );
    case "check":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </span>
      );
    case "edit":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
          </svg>
        </span>
      );
    case "download":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </span>
      );
    case "x":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </span>
      );
    case "trend":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
            <polyline points="16 7 22 7 22 13" />
          </svg>
        </span>
      );
    case "layers":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <polygon points="12 2 2 7 12 12 22 7 12 2" />
            <polyline points="2 17 12 22 22 17" />
            <polyline points="2 12 12 17 22 12" />
          </svg>
        </span>
      );
    case "plus":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </span>
      );
    case "trash":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <path d="M3 6h18" />
            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
            <line x1="10" y1="11" x2="10" y2="17" />
            <line x1="14" y1="11" x2="14" y2="17" />
          </svg>
        </span>
      );
    case "eye":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </span>
      );
    case "eyeOff":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
            <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
            <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
            <line x1="2" y1="2" x2="22" y2="22" />
          </svg>
        </span>
      );
    case "sun":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2" />
            <path d="M12 20v2" />
            <path d="m4.93 4.93 1.41 1.41" />
            <path d="m17.66 17.66 1.41 1.41" />
            <path d="M2 12h2" />
            <path d="M20 12h2" />
            <path d="m6.34 17.66-1.41 1.41" />
            <path d="m19.07 4.93-1.41 1.41" />
          </svg>
        </span>
      );
    case "moon":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
          </svg>
        </span>
      );
    case "lock":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </span>
      );
    case "filter":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
          </svg>
        </span>
      );
    case "link":
      return (
        <span className="icon">
          <svg {...props} width={14} height={14}>
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
          </svg>
        </span>
      );
    case "columns":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <rect width="18" height="18" x="3" y="3" rx="2" />
            <path d="M9 3v18" />
            <path d="M15 3v18" />
          </svg>
        </span>
      );
    case "wrap":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <line x1="3" x2="21" y1="6" y2="6" />
            <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
            <polyline points="16 16 14 18 16 20" />
            <line x1="3" x2="10" y1="18" y2="18" />
          </svg>
        </span>
      );
    case "book":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
          </svg>
        </span>
      );
    case "help":
      return (
        <span className="icon">
          <svg {...props} width={16} height={16}>
            <circle cx="12" cy="12" r="10" />
            <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
            <path d="M12 17h.01" />
          </svg>
        </span>
      );
    case "chart":
      return (
        <span className="icon">
          <svg {...props}>
            <path d="M3 3v18h18" />
            <path d="m19 9-5 5-4-4-3 3" />
          </svg>
        </span>
      );
    case "terminal":
      return (
        <span className="icon">
          <svg {...props}>
            <polyline points="4 17 10 11 4 5" />
            <line x1="12" y1="19" x2="20" y2="19" />
          </svg>
        </span>
      );
    case "printer":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <polyline points="6 9 6 2 18 2 18 9" />
            <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
            <rect x="6" y="14" width="12" height="8" />
          </svg>
        </span>
      );
    case "bookmark":
      return (
        <span className="icon">
          <svg {...props} width={15} height={15}>
            <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
          </svg>
        </span>
      );
    default:
      return <span className="icon">•</span>;
  }
}
