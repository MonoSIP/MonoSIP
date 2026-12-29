import {
  AlertDialog,
  Button as ThemesButton,
  Card,
  Checkbox as ThemesCheckbox,
  Dialog,
  DropdownMenu,
  Flex,
  Heading,
  IconButton,
  Select as ThemesSelect,
  SegmentedControl,
  Switch as ThemesSwitch,
  Text,
  TextArea,
  TextField as ThemesTextField,
  Theme,
  Tooltip,
  useThemeContext,
} from "@radix-ui/themes";
import { ChevronLeft, ChevronRight, type LucideIcon } from "lucide-react";
import {
  useCallback,
  useId,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ComponentProps,
  type FocusEventHandler,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";
import { useStore } from "../store";

type Tone = "cyan" | "coral" | "blue" | "success" | "warn" | "danger";

const TONE_COLOR = {
  cyan: "cyan",
  coral: "orange",
  blue: "blue",
  success: "green",
  warn: "amber",
  danger: "red",
} as const;

type ThemesButtonProps = ComponentProps<typeof ThemesButton>;

/** Pages rendered outside the app shell (tests) still need a theme for these components. */
function InTheme({ children }: { children: ReactNode }) {
  let ready = true;
  try {
    useThemeContext();
  } catch {
    ready = false;
  }
  if (ready) return children;
  return (
    <Theme appearance="dark" accentColor="teal" grayColor="slate" hasBackground panelBackground="translucent" radius="medium" scaling="100%">
      {children}
    </Theme>
  );
}

type ButtonProps = ThemesButtonProps & {
  /** Disable the control until the server answers. */
  pending?: boolean;
};

/** Radix Themes button. Secondary actions stay soft; pass variant="solid" for the main action. */
export function Button({ variant = "soft", pending, disabled, ...props }: ButtonProps) {
  return (
    <InTheme>
      <ThemesButton
        variant={variant}
        disabled={disabled || pending}
        aria-busy={pending || undefined}
        {...props}
      />
    </InTheme>
  );
}

/**
 * One in-flight server call per key. A second click on the same key is ignored
 * until the first promise settles, including the render before `pending` flips.
 */
export function usePendingAction() {
  const locks = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const run = useCallback(async (key: string, fn: () => Promise<unknown>) => {
    if (locks.current.has(key)) return;
    locks.current.add(key);
    setPending(new Set(locks.current));
    try {
      await fn();
    } finally {
      locks.current.delete(key);
      setPending(new Set(locks.current));
    }
  }, []);
  const isPending = useCallback((key: string) => pending.has(key), [pending]);
  return { run, isPending };
}

export function TooltipProvider({ children }: { children: ReactNode }) {
  const theme = useStore((s) => s.theme);
  return (
    <Theme
      appearance={theme}
      accentColor="teal"
      grayColor="slate"
      hasBackground
      panelBackground="translucent"
      radius="medium"
      scaling="100%"
      style={{ height: "100%" }}
    >
      {children}
    </Theme>
  );
}

export function Surface({
  className,
  children,
  size = "4",
}: {
  className?: string;
  children: ReactElement;
  size?: "1" | "2" | "3" | "4" | "5";
}) {
  return (
    <InTheme>
      <Card asChild size={size} className={className}>
        {children}
      </Card>
    </InTheme>
  );
}

export function PageHeader({
  icon: Icon,
  title,
  description,
  tone = "cyan",
  actions,
}: {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  tone?: Tone;
  actions?: ReactNode;
}) {
  return (
    <InTheme>
    <Flex align="center" justify="between" gap="4" mb="4" className="page-header">
      <Flex align="center" gap="3" className="page-header-title">
        <Text color={TONE_COLOR[tone]} as="span" className="page-header-icon">
          <Icon size={22} strokeWidth={2.25} />
        </Text>
        <div>
          {description ? (
            <>
              <Heading as="h1" className="sr-only">
                {title}
              </Heading>
              <Text as="p" size="2" className="page-header-desc">
                {description}
              </Text>
            </>
          ) : (
            <Heading as="h1" size="6" weight="medium" wrap="balance">
              {title}
            </Heading>
          )}
        </div>
      </Flex>
      {actions ? (
        <Flex gap="2" align="center" className="toolbar toolbar-actions">
          {actions}
        </Flex>
      ) : null}
    </Flex>
    </InTheme>
  );
}

export function StatTile({
  icon: Icon,
  label,
  value,
  tone = "cyan",
}: {
  icon: LucideIcon;
  label: string;
  value: ReactNode;
  tone?: Tone;
}) {
  return (
    <InTheme>
    <Card size="2" className="stat-tile" data-tone={tone}>
      <Flex direction="column" gap="1">
        <Flex align="center" gap="2" className="stat-label">
          <Text color={TONE_COLOR[tone]} as="span">
            <Icon size={15} strokeWidth={2.25} />
          </Text>
          <Text size="2" color="gray">
            {label}
          </Text>
        </Flex>
        <Text size="7" weight="bold" className="stat-value">
          {value}
        </Text>
      </Flex>
    </Card>
    </InTheme>
  );
}

type FieldBase = {
  label: string;
  icon?: LucideIcon;
  hint?: string;
  className?: string;
};

function FieldLabel({
  htmlFor,
  icon: Icon,
  children,
}: {
  htmlFor?: string;
  icon?: LucideIcon;
  children: ReactNode;
}) {
  return (
    <Text as="label" htmlFor={htmlFor} size="2" weight="medium" className="field-label">
      {Icon ? <Icon size={14} strokeWidth={2.25} /> : null}
      {children}
    </Text>
  );
}

export function Field({ label, icon, hint, className, children }: FieldBase & { children: ReactNode }) {
  return (
    <InTheme>
    <Flex direction="column" gap="1" mb="2" className={`field ${className ?? ""}`}>
      <FieldLabel icon={icon}>{label}</FieldLabel>
      {children}
      {hint ? (
        <Text size="1" color="gray">
          {hint}
        </Text>
      ) : null}
    </Flex>
    </InTheme>
  );
}

type TextInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "color" | "children">;

export function TextField({ label, icon: Icon, hint, className, id, ...props }: FieldBase & TextInputProps) {
  const autoId = useId();
  const fieldId = id ?? autoId;
  return (
    <InTheme>
    <Flex direction="column" gap="1" mb="2" className={`field ${className ?? ""}`}>
      <FieldLabel htmlFor={fieldId}>{label}</FieldLabel>
      <ThemesTextField.Root id={fieldId} {...(props as ComponentProps<typeof ThemesTextField.Root>)}>
        {Icon ? (
          <ThemesTextField.Slot>
            <Icon size={16} strokeWidth={2} />
          </ThemesTextField.Slot>
        ) : null}
      </ThemesTextField.Root>
      {hint ? (
        <Text size="1" color="gray">
          {hint}
        </Text>
      ) : null}
    </Flex>
    </InTheme>
  );
}

export type SelectOption = { value: string; label: string; disabled?: boolean };

const EMPTY_OPTION = "__empty__";

export function SelectInput({
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  id,
  className,
  "aria-label": ariaLabel,
  required,
}: {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  required?: boolean;
}) {
  const encoded = value === "" ? EMPTY_OPTION : value;
  const known = options.some((option) => (option.value === "" ? EMPTY_OPTION : option.value) === encoded);
  return (
    <InTheme>
    <ThemesSelect.Root
      // Stay controlled for an unknown value: "" shows the placeholder. undefined
      // flipped Radix to uncontrolled, and re-picking the last option did nothing.
      value={known ? encoded : ""}
      onValueChange={(next) => onValueChange(next === EMPTY_OPTION ? "" : next)}
      disabled={disabled}
      required={required}
      size="2"
    >
      <ThemesSelect.Trigger
        id={id}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className={className}
      />
      <ThemesSelect.Content position="popper" sideOffset={4}>
        {options.map((option) => (
          <ThemesSelect.Item
            key={option.value === "" ? EMPTY_OPTION : option.value}
            value={option.value === "" ? EMPTY_OPTION : option.value}
            disabled={option.disabled}
          >
            {option.label}
          </ThemesSelect.Item>
        ))}
      </ThemesSelect.Content>
    </ThemesSelect.Root>
    </InTheme>
  );
}

export function SelectField({
  label,
  icon: Icon,
  hint,
  className,
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  required,
  id,
}: FieldBase & {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  id?: string;
}) {
  const autoId = useId();
  const fieldId = id ?? autoId;
  return (
    <InTheme>
    <Flex direction="column" gap="1" mb="2" className={`field ${className ?? ""}`}>
      <FieldLabel htmlFor={fieldId} icon={Icon}>
        {label}
      </FieldLabel>
      <SelectInput
        id={fieldId}
        value={value}
        onValueChange={onValueChange}
        options={options}
        placeholder={placeholder}
        disabled={disabled}
        required={required}
      />
      {hint ? (
        <Text size="1" color="gray">
          {hint}
        </Text>
      ) : null}
    </Flex>
    </InTheme>
  );
}

type TextAreaProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "size" | "color" | "children">;

export function TextAreaField({ label, icon: Icon, hint, className, id, ...props }: FieldBase & TextAreaProps) {
  const autoId = useId();
  const fieldId = id ?? autoId;
  return (
    <InTheme>
    <Flex direction="column" gap="1" mb="2" className={`field ${className ?? ""}`}>
      <FieldLabel htmlFor={fieldId} icon={Icon}>
        {label}
      </FieldLabel>
      <TextArea id={fieldId} {...(props as ComponentProps<typeof TextArea>)} />
      {hint ? (
        <Text size="1" color="gray">
          {hint}
        </Text>
      ) : null}
    </Flex>
    </InTheme>
  );
}

/** Compact icon-only control for table / list actions */
/**
 * Icon tooltips open on focus only when the user tabbed there. A dialog that
 * auto-focuses its first icon button otherwise opens the tooltip, and the first
 * Escape closes only the tooltip instead of the dialog.
 */
let focusFromTab = false;
if (typeof document !== "undefined") {
  document.addEventListener("keydown", (e) => {
    focusFromTab = e.key === "Tab";
  }, true);
  document.addEventListener("pointerdown", () => {
    focusFromTab = false;
  }, true);
}

function tooltipFocusGuard<E extends Element>(onFocus?: FocusEventHandler<E>): FocusEventHandler<E> {
  return (event) => {
    onFocus?.(event);
    // Radix skips opening the tooltip for a prevented focus event.
    if (!focusFromTab) event.preventDefault();
  };
}

export function IconBtn({
  icon: Icon,
  label,
  danger,
  primary,
  className,
  type,
  pending,
  disabled,
  ...props
}: {
  icon: LucideIcon;
  label: string;
  danger?: boolean;
  primary?: boolean;
  pending?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "color">) {
  return (
    <InTheme>
    <Tooltip content={label}>
      <IconButton
        type={type ?? "button"}
        variant={primary || danger ? "solid" : "soft"}
        color={danger ? "red" : undefined}
        aria-label={label}
        aria-busy={pending || undefined}
        className={className}
        disabled={disabled || pending}
        {...props}
        onFocus={tooltipFocusGuard(props.onFocus)}
      >
        <Icon size={16} strokeWidth={2.25} />
      </IconButton>
    </Tooltip>
    </InTheme>
  );
}

export function IconLink({
  icon: Icon,
  label,
  className,
  ...props
}: {
  icon: LucideIcon;
  label: string;
} & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <InTheme>
    <Tooltip content={label}>
      <IconButton asChild variant="soft" className={className} aria-label={label}>
        <a {...props} onFocus={tooltipFocusGuard(props.onFocus)}>
          <Icon size={16} strokeWidth={2.25} />
        </a>
      </IconButton>
    </Tooltip>
    </InTheme>
  );
}

export function SectionCard({
  title,
  icon: Icon,
  children,
  actions,
  className,
  /** Flush body padding — use for tables so headers align cleanly */
  flush = false,
}: {
  title?: string;
  icon?: LucideIcon;
  tone?: Tone;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
  flush?: boolean;
}) {
  return (
    <InTheme>
    <Card asChild size="2" className={`section-card ${flush ? "section-card-flush" : ""} ${className ?? ""}`} style={flush ? { padding: 0 } : undefined}>
      <section>
      {title || actions ? (
        <Flex align="center" justify="between" gap="3" mb={flush ? "0" : "3"} px={flush ? "4" : "0"} pt={flush ? "3" : "0"} className="section-card-head">
          {title ? (
            <Heading as="h2" size="4" weight="medium" className="section-card-title">
              {Icon ? <Icon size={16} strokeWidth={2.25} /> : null}
              {title}
            </Heading>
          ) : (
            <span />
          )}
          {actions ? (
            <Flex gap="2" align="center" className="toolbar toolbar-actions">
              {actions}
            </Flex>
          ) : null}
        </Flex>
      ) : null}
      <div className={`section-card-body ${flush ? "section-card-body-flush" : ""}`}>{children}</div>
      </section>
    </Card>
    </InTheme>
  );
}

/**
 * On/off switch. `pending` disables it while a save is in flight, so a second
 * click can't race the first.
 */
export function Switch({
  checked,
  onChange,
  label,
  pending,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  pending?: boolean;
  disabled?: boolean;
}) {
  return (
    <InTheme>
    <ThemesSwitch
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled || pending}
      aria-label={label}
      aria-busy={pending || undefined}
    />
    </InTheme>
  );
}

export function Checkbox({
  checked,
  onCheckedChange,
  label,
  disabled,
  className,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <InTheme>
    <Flex align="center" gap="2" className={`ui-check ${className ?? ""}`}>
      <ThemesCheckbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      />
      <Text as="label" htmlFor={id} size="2" className="ui-check-label">
        {label}
      </Text>
    </Flex>
    </InTheme>
  );
}

export function Segmented<T extends string>({
  value,
  onValueChange,
  options,
  className,
  "aria-label": ariaLabel,
}: {
  value: T;
  onValueChange: (value: T) => void;
  options: Array<{ value: T; label: ReactNode; disabled?: boolean }>;
  className?: string;
  "aria-label"?: string;
}) {
  return (
    <InTheme>
    <SegmentedControl.Root
      value={value}
      onValueChange={(next) => {
        // Radix Themes forces every SegmentedControl.Item to disabled={false}, so a
        // disabled option must be refused here or it is still selectable.
        if (options.some((o) => o.value === next && !o.disabled)) onValueChange(next as T);
      }}
      className={className}
      aria-label={ariaLabel}
    >
      {options.map((option) => (
        <SegmentedControl.Item
          key={option.value}
          value={option.value}
          aria-disabled={option.disabled || undefined}
          data-disabled={option.disabled || undefined}
        >
          {option.label}
        </SegmentedControl.Item>
      ))}
    </SegmentedControl.Root>
    </InTheme>
  );
}

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  eyebrow,
  children,
  footer,
  headerAside,
  className,
  dismissable = true,
  maxWidth = "36rem",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  eyebrow?: string;
  children?: ReactNode;
  footer?: ReactNode;
  headerAside?: ReactNode;
  className?: string;
  dismissable?: boolean;
  maxWidth?: string;
}) {
  return (
    <InTheme>
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        className={`max-h-[90vh] overflow-y-auto ${className ?? ""}`}
        maxWidth={maxWidth}
        onEscapeKeyDown={(event) => {
          if (!dismissable) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (!dismissable) event.preventDefault();
        }}
      >
        <Flex align="start" justify="between" gap="3" mb="3">
          <div>
            {eyebrow ? (
              <Text size="1" weight="bold" color="gray" style={{ letterSpacing: "0.04em", textTransform: "uppercase" }}>
                {eyebrow}
              </Text>
            ) : null}
            <Dialog.Title>{title}</Dialog.Title>
            {description ? (
              <Dialog.Description>{description}</Dialog.Description>
            ) : (
              <Dialog.Description className="sr-only">{title}</Dialog.Description>
            )}
          </div>
          {headerAside}
        </Flex>
        {children}
        {footer ? (
          <Flex justify="end" gap="2" mt="4">
            {footer}
          </Flex>
        ) : null}
      </Dialog.Content>
    </Dialog.Root>
    </InTheme>
  );
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  onConfirm,
  pending,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  pending?: boolean;
}) {
  return (
    <InTheme>
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Content maxWidth="24rem">
        <AlertDialog.Title>{title}</AlertDialog.Title>
        <AlertDialog.Description>{description}</AlertDialog.Description>
        <Flex justify="end" gap="2" mt="4">
          <AlertDialog.Cancel>
            <Button type="button" pending={pending}>
              {cancelLabel}
            </Button>
          </AlertDialog.Cancel>
          <AlertDialog.Action>
            <Button type="button" variant="solid" color="red" pending={pending} onClick={onConfirm}>
              {confirmLabel}
            </Button>
          </AlertDialog.Action>
        </Flex>
      </AlertDialog.Content>
    </AlertDialog.Root>
    </InTheme>
  );
}

export function Menu({
  trigger,
  children,
  side = "bottom",
  align = "start",
}: {
  trigger: ReactElement;
  children: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
}) {
  return (
    <InTheme>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Content side={side} align={align} sideOffset={6}>
        {children}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
    </InTheme>
  );
}

export function MenuItem({ onSelect, children }: { onSelect?: () => void; children: ReactNode }) {
  return (
    <InTheme>
    <DropdownMenu.Item
      onSelect={() => {
        onSelect?.();
      }}
    >
      {children}
    </DropdownMenu.Item>
    </InTheme>
  );
}

/** Page numbers to show: first, last, and two either side of the current one. */
export function pageWindow(page: number, pages: number): Array<number | "gap"> {
  const keep = new Set([1, pages, page - 2, page - 1, page, page + 1, page + 2]);
  const out: Array<number | "gap"> = [];
  for (let p = 1; p <= pages; p++) {
    if (!keep.has(p)) continue;
    const prev = out[out.length - 1];
    if (typeof prev === "number" && p - prev > 1) out.push("gap");
    out.push(p);
  }
  return out;
}

/** Table footer: "26–50 of 340", rows per page, and page buttons. */
export function Pagination({
  page,
  pageSize,
  total,
  onPage,
  onPageSize,
  sizes = [25, 50, 100],
  labels,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  onPageSize?: (size: number) => void;
  sizes?: number[];
  labels: { range: (from: number, to: number, total: number) => string; perPage: string; prev: string; next: string; page: (n: number) => string };
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav className="pager" aria-label={labels.page(page)}>
      <span className="pager-range">{labels.range(from, to, total)}</span>
      <div className="pager-controls">
        {onPageSize ? (
          <label className="pager-size">
            <span>{labels.perPage}</span>
            <SelectInput
              aria-label={labels.perPage}
              value={String(pageSize)}
              onValueChange={(v) => onPageSize(Number(v))}
              options={sizes.map((n) => ({ value: String(n), label: String(n) }))}
            />
          </label>
        ) : null}
        <button
          type="button"
          className="pager-btn"
          aria-label={labels.prev}
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
        >
          <ChevronLeft size={16} />
        </button>
        {pageWindow(page, pages).map((p, i) =>
          p === "gap" ? (
            <span key={`gap-${i}`} className="pager-gap" aria-hidden>
              …
            </span>
          ) : (
            <button
              key={p}
              type="button"
              className={`pager-btn${p === page ? " is-current" : ""}`}
              aria-label={labels.page(p)}
              aria-current={p === page ? "page" : undefined}
              onClick={() => onPage(p)}
            >
              {p}
            </button>
          ),
        )}
        <button
          type="button"
          className="pager-btn"
          aria-label={labels.next}
          disabled={page >= pages}
          onClick={() => onPage(page + 1)}
        >
          <ChevronRight size={16} />
        </button>
      </div>
    </nav>
  );
}
