import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from './ui/index.js'

interface ErrorBoundaryProps {
  children: ReactNode
  /** Optional close callback (e.g. for side panels / modals) so users can dismiss a broken panel. */
  onClose?: () => void
  /** Compact inline style for panels rather than full-page fallback. */
  label?: string
  /** Full .overlay scrim shell + .detail-card skin (styles.css): a crashed
   *  phone detail card must render as a dialog above the float layer, never
   *  in-flow page-bottom content the "jump to now" pill paints over. */
  overlay?: boolean
}

interface ErrorBoundaryState {
  error: Error | null
}

/**
 * React ErrorBoundary catching lazy-chunk load errors and unexpected render
 * crashes so the UI never blanks out (especially offline or across deploys).
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('tada ErrorBoundary caught:', error, info.componentStack)
  }

  private reset = () => {
    this.setState({ error: null })
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children

    const title = this.props.label ? `couldn't open ${this.props.label}` : 'something went wrong'
    const body = (
      <>
        <div className="error-boundary-head">
          <strong>{title}</strong>
          {this.props.onClose && (
            <Button size="sm" square aria-label="close" onClick={this.props.onClose}>
              ×
            </Button>
          )}
        </div>
        <p className="error-line">{this.state.error.message || 'unexpected error'}</p>
        <div className="act-line">
          <Button size="sm" variant="primary" onClick={this.reset}>
            try again
          </Button>
          <Button size="sm" onClick={() => window.location.reload()}>
            reload
          </Button>
        </div>
      </>
    )
    if (!this.props.overlay) return <div className="error-boundary" role="alert">{body}</div>
    return (
      <div className="error-boundary error-boundary--overlay" role="alert">
        <div className="detail-card error-boundary-card">{body}</div>
      </div>
    )
  }
}
