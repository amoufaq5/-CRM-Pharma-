/**
 * Reading what an administrator typed. Small, and shared by every form in the two
 * administration areas so each one checks a reason the same way.
 */

/** The named fields of a form on the page, as strings; a checkbox reads "1" when ticked. */
export function formValues(form: HTMLFormElement): Record<string, string> {
  const values: Record<string, string> = {};
  for (const el of form.querySelectorAll("input[name], select[name], textarea[name]")) {
    if (el instanceof HTMLInputElement) {
      values[el.name] = el.type === "checkbox" ? (el.checked ? "1" : "") : el.value.trim();
    } else if (el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      values[el.name] = el.value.trim();
    }
  }
  return values;
}

/**
 * A reason the server will accept: every attributed write in this lineage takes 10–1000
 * characters (0061), so the device refuses a shorter one before asking rather than after.
 */
export const REASON_MIN = 10;
export const REASON_MAX = 1000;

export function isReason(value: string | undefined): value is string {
  return value !== undefined && value.trim().length >= REASON_MIN && value.trim().length <= REASON_MAX;
}

/** An integer typed into a box, or null when the box is empty or not a whole number. */
export function wholeNumber(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  return /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : null;
}

/** Attaches a submit handler to a form that never navigates the page. */
export function onSubmit(root: HTMLElement, formId: string, handler: (form: HTMLFormElement) => void): void {
  const form = root.querySelector<HTMLFormElement>(`#${formId}`);
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    handler(form);
  });
}
