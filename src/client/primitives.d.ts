/**
 * The subset of DSH's page-level UI primitives this plugin uses.
 *
 * The module is provided by the page's module table (an `immediately` dynamic
 * Client package in DSH 0.4; the browser keeps resolving the package-root
 * specifier). It has no installable type package for third-party plugins, so
 * this local declaration is the contract. Keep it in sync with the components
 * actually used in `src/client` and with DSH's React 19 client runtime.
 */
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type {
    ButtonHTMLAttributes,
    ComponentType,
    InputHTMLAttributes,
    ReactElement,
    ReactNode,
  } from 'react'

  export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: 'primary' | 'ghost' | 'outline' | 'toolbar'
    size?: 'sm' | 'md'
    icon?: ReactNode
  }

  export const Button: ComponentType<ButtonProps>

  interface ModalBaseProps {
    open: boolean
    title: string
    onClose: () => void
    tone?: 'warning'
    description?: string
    footer?: ReactNode
    className?: string
    contentClassName?: string
    shortcutModal?: string
    backdropBlur?: boolean
    children?: ReactNode
  }

  export type ModalProps = ModalBaseProps &
    ({ headless: true; closeLabel?: never } | { headless?: false; closeLabel: string })

  export const Modal: ComponentType<ModalProps>

  export interface ToastProps {
    text: string
    icon?: ReactNode
    tone?: 'success'
    anchor?: HTMLElement | null
    holdMs?: number
    actions?: readonly { label: string; prefix?: string; onClick: () => void }[]
    onDone: () => void
  }

  export const Toast: ComponentType<ToastProps>

  export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
    icon?: ReactNode
  }

  export const Input: ComponentType<InputProps>

  export interface CheckboxProps {
    checked: boolean
    disabled?: boolean
    label: string
    title?: string | undefined
    className?: string
    onChange: (checked: boolean) => void
    modalAutofocus?: boolean
    indeterminate?: boolean
  }

  export const Checkbox: ComponentType<CheckboxProps>

  export interface SegmentedTabItem {
    value: string
    label: ReactNode
    id: string
    panelId: string
  }

  export interface SegmentedTabsProps {
    value: string
    items: readonly [SegmentedTabItem, ...SegmentedTabItem[]]
    label: string
    className?: string | undefined
    size?: 'sm' | 'md' | undefined
    onChange: (value: string) => void
  }

  export const SegmentedTabs: ComponentType<SegmentedTabsProps>

  export interface TagProps {
    tone?: 'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger'
    className?: string | undefined
    children?: ReactNode
  }

  export const Tag: ComponentType<TagProps>

  export interface StateDotProps {
    state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle'
    size?: number | undefined
    className?: string | undefined
    appearance?: 'dot' | 'step'
  }

  export const StateDot: ComponentType<StateDotProps>

  export interface TooltipProps {
    label: string | (() => string)
    children: ReactElement
    side?: 'top' | 'bottom' | 'left' | 'right'
    align?: 'center' | 'end'
    delayMs?: number
    focusDelayMs?: number
    gap?: number
    disabled?: boolean
    portal?: boolean
    maxWidth?: number
    openOnClick?: boolean
    onlyWhenClipped?: boolean
  }

  export const Tooltip: ComponentType<TooltipProps>

  export interface IconProps {
    size?: number
    className?: string
  }

  export const IconArchiveOutlineRegular: ComponentType<IconProps>
  export const IconCheckOutlineRegular: ComponentType<IconProps>
  export const IconChevronLeftOutlineRegular: ComponentType<IconProps>
  export const IconChevronRightOutlineRegular: ComponentType<IconProps>
  export const IconCloseOutlineRegular: ComponentType<IconProps>
  export const IconLoadingOutlineRegular: ComponentType<IconProps>
  export const IconRefreshOutlineRegular: ComponentType<IconProps>
  export const IconSearchOutlineRegular: ComponentType<IconProps>
  export const IconTrashOutlineRegular: ComponentType<IconProps>
  export const IconUnarchiveOutlineRegular: ComponentType<IconProps>
  export const IconWarningTriangleOutlineRegular: ComponentType<IconProps>
}
