export type SourceLocation = {
  line?: number;
  col?: number;
  end_line?: number;
  end_col?: number;
};

/** Codex prints inclusive, one-based locations in either compiler or GitHub form. */
export function sourceLocation(
  value: string,
): SourceLocation & { path: string } {
  const suffix =
    /:([1-9]\d*)(?::([1-9]\d*))?(?:[-\u2013]([1-9]\d*)(?::([1-9]\d*))?)?$/.exec(
      value,
    ) ??
    /#L([1-9]\d*)(?:C([1-9]\d*))?(?:[-\u2013]L?([1-9]\d*)(?:C([1-9]\d*))?)?$/.exec(
      value,
    );
  if (!suffix || suffix.slice(1).some((n) => n && Number(n) > 2147483647))
    return { path: value };
  return {
    path: value.slice(0, suffix.index),
    line: Number(suffix[1]),
    ...(suffix[2] && { col: Number(suffix[2]) }),
    ...(suffix[3] && { end_line: Number(suffix[3]) }),
    ...(suffix[4] && { end_col: Number(suffix[4]) }),
  };
}
