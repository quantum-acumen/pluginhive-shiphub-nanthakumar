import { Component } from 'react'
import type { ReactNode } from 'react'
import { unexpectedErrorMessage } from '../../utils/errorHandler'
import ErrorMessage from './ErrorMessage'

interface ErrorBoundaryProps {
  children: ReactNode
  title?: string
  reload?: boolean
}

export default class ErrorBoundary extends Component<ErrorBoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children

    return (
      <ErrorMessage
        title={this.props.title ?? 'This part of ShipHub could not load.'}
        message={unexpectedErrorMessage}
        retryLabel={this.props.reload ? 'Reload page' : 'Retry'}
        onRetry={() => this.props.reload ? window.location.reload() : this.setState({ failed: false })}
      />
    )
  }
}
