import { type CSSProperties, type ReactNode, useId, useState } from "react";
import { type AgentKind, agentKind } from "../agentKind";
import type { AgentStateKind } from "./agentSession";
import "./AgentCharacter.css";

// The agents' icons as small characters that act out their status. The art is
// split into parts and AgentCharacter.css moves them, so a mood costs no
// script. AgentStatusIcon loads this module after the static icons.

/** Claude Code's critter on its pixel grid: 1.5 units are one CSS pixel. */
const claude = (
  <svg viewBox="0 0 24 24" fill="#d97757">
    <path className="ac-leg-1" d="M4.5 15H6v4.5H4.5z" />
    <path className="ac-leg-3" d="M15 15h1.5v4.5H15z" />
    <path className="ac-legs-even" d="M7.5 15H9v4.5H7.5zM18 15h1.5v4.5H18z" />
    <g className="ac-torso">
      <path className="ac-arm-left" d="M0 10.5h4.5v3H0z" />
      <path className="ac-arm-right" d="M19.5 10.5H24v3h-4.5z" />
      <path d="M3 4.5h18v12H3z" />
      <path
        className="ac-eyes"
        fill="#24130d"
        d="M6 7.5h1.5v3H6zM16.5 7.5H18v3h-1.5z"
      />
      <path className="ac-mouth" fill="#24130d" d="M10.5 10.5h3v3h-3z" />
    </g>
  </svg>
);

/** Codex's blossom, whose >_ is its face. */
function Codex() {
  const gradient = useId();
  return (
    <svg viewBox="0 0 19.2 19.2" fill="none">
      <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
        <stop stopColor="#b1a7ff" />
        <stop offset=".5" stopColor="#7a9dff" />
        <stop offset="1" stopColor="#3941ff" />
      </linearGradient>
      <g className="ac-blob">
        <path
          fill={`url(#${gradient})`}
          transform="translate(-2.4 -2.4)"
          d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388z"
        />
      </g>
      <g
        className="ac-face"
        stroke="#fff"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path className="ac-chevron" d="M5.5 7.1l1.5 2.6-1.5 2.5" />
        <path className="ac-dash" d="M10.2 12.2h3.5" />
      </g>
    </svg>
  );
}

const FACE = "M-4.8-5.3H4.8L5.3-4.8V4.8L4.8 5.3H-4.8L-5.3 4.8V-4.8z";
/**
 * The cube's left, right, top and three far faces, ten units a side. Where two
 * meet they reach past their edge, so that no seam shows between them.
 */
const CUBE_FACES = [
  "M-5-5H5V5L4.8 5.3H-4.8L-5.3 4.8V-4.8z",
  "M5-5L5.3-4.8V4.8L4.8 5.3H-4.8L-5 5z",
  "M-5-5L-4.8-5.3H4.8L5.3-4.8V4.8L5 5z",
  FACE,
  FACE,
  FACE,
];

/**
 * Cursor's logo is a cube drawn only from outside, two of its faces cut to
 * half; the notch they leave is an arrow, which steps out as a pointer.
 */
const cursor = (
  <>
    <span className="ac-cube">
      <span className="ac-cube-axis">
        <span className="ac-cube-turn">
          <span className="ac-cube-body">
            {CUBE_FACES.map((d, side) => (
              <svg key={side} viewBox="-6 -6 12 12" fill="currentColor">
                <path d={d} />
              </svg>
            ))}
          </span>
        </span>
      </span>
    </span>
    <svg className="ac-pointer" viewBox="0 0 24 24" fill="currentColor">
      <circle
        className="ac-click"
        cx="22.5"
        cy="6"
        r="5"
        fill="none"
        stroke="var(--accent)"
        strokeWidth="1.8"
      />
      <path d="M1.5 6h21L12 24V12z" />
    </svg>
  </>
);

function art(kind: AgentKind, icon: ReactNode) {
  if (kind === "claude") return claude;
  if (kind === "codex") return <Codex />;
  return kind === "cursor" ? cursor : icon;
}

/** A mark over a thicker copy in the row's tone, legible on top of any icon. */
function mark(className: string, d: string) {
  return (
    <g className={className}>
      <path className="ac-halo" d={d} />
      <path d={d} />
    </g>
  );
}

/** What floats above a character's shoulder in some moods. */
const PROPS: Partial<Record<AgentStateKind, ReactNode>> = {
  background: mark("ac-doze", "M18.5 0h4.5l-4.5 5h4.5"),
  blocked: mark("ac-bang", "M22 -1v4M22 6.4v.1"),
  done: (
    <path
      className="ac-sparks"
      d="M2 -1v4M0 1h4M22 -2v4M20 0h4M12 -4v3M-2 9h3M23 9h3"
    />
  ),
};

/** Seconds into its loop an icon starts, so that a list never moves as one. */
export function characterOffset(id: string): number {
  let hash = 7;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return ((hash >>> 8) % 480) / 10;
}

export function AgentCharacter({
  agent,
  mood,
  children,
}: {
  agent?: string;
  mood: AgentStateKind;
  /** The agent's static icon, for the brands without art of their own. */
  children: ReactNode;
}) {
  const kind = agentKind(agent);
  const offset = characterOffset(useId());
  // Celebrating or toppling is for a status that arrives while the icon is on
  // screen, not for every finished agent of a page that just opened.
  const [first, setFirst] = useState<AgentStateKind | null>(mood);
  if (first !== null && first !== mood) setFirst(null);

  return (
    <span
      className="agent-character"
      data-agent={kind}
      data-mood={mood}
      data-fresh={first === null || undefined}
      title={agent || "Agent"}
      style={{ "--ac-delay": `-${offset}s` } as CSSProperties}
    >
      <span className="ac-move">
        <span className="ac-pose">{art(kind, children)}</span>
      </span>
      {PROPS[mood] ? (
        <svg className="ac-prop" viewBox="0 0 24 24" fill="none">
          {PROPS[mood]}
        </svg>
      ) : null}
    </span>
  );
}
