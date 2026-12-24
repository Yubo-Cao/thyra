import { useId, type ReactNode } from "react";
import { cn } from "../../utils";
import "./fields.css";

export type RadioProps = {
  /** Shared by the options of one choice, so arrow keys move between them. */
  name: string;
  checked: boolean;
  /** Called when this option becomes the chosen one. */
  onSelect: () => void;
  children: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  className?: string;
};

/**
 * One option of an exclusive choice in a form; put the options in an element
 * with role="radiogroup". A native `<input type="radio">` with the look of
 * Checkbox, marked by a solid square instead of a tick.
 */
export function Radio({
  name,
  checked,
  onSelect,
  children,
  description,
  disabled = false,
  className,
}: RadioProps) {
  const descriptionId = useId();
  return (
    <div
      data-slot="radio"
      data-selected={checked || undefined}
      data-disabled={disabled || undefined}
      className={cn("checkbox ui-checkbox ui-radio", className)}
    >
      <label className="checkbox__content">
        <input
          type="radio"
          name={name}
          className="ui-choice-input"
          checked={checked}
          disabled={disabled}
          aria-describedby={description ? descriptionId : undefined}
          onChange={() => onSelect()}
        />
        <span className="checkbox__control">
          <span className="checkbox__indicator">
            {checked ? <span className="ui-radio-mark" /> : null}
          </span>
        </span>
        <span className="label" data-slot="label">
          {children}
        </span>
      </label>
      {description ? (
        <span
          id={descriptionId}
          className="description"
          data-slot="description"
        >
          {description}
        </span>
      ) : null}
    </div>
  );
}
