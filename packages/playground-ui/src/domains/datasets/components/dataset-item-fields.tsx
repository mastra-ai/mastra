export interface DatasetItemJsonFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Overrides the field's label; `null` hides it. */
  label?: string | null;
  /** The editor's accessible name when it differs from the label, e.g. with the label hidden. */
  editorLabel?: string;
  description?: string;
  placeholder?: string;
  /** The editor's height, e.g. `min-h-30` or `h-80`. */
  className?: string;
}
