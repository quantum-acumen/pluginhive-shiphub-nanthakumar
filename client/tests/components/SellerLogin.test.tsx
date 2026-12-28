import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import SellerLogin from '../../src/components/SellerLogin'
import { AuthProvider } from '../../src/auth/AuthProvider'
import { useAuth } from '../../src/auth/AuthContext'
import { loginSeller } from '../../src/api/auth'
import { clearSession, getAccessToken } from '../../src/auth/session'
import { ApiError } from '../../src/utils/errorHandler'

vi.mock('../../src/api/auth')

afterEach(() => {
  cleanup()
  clearSession()
  vi.resetAllMocks()
})

function LoginScreen() {
  const { user } = useAuth()
  return user ? <h1>{user.name}</h1> : <SellerLogin />
}

async function submitLogin() {
  render(<AuthProvider><LoginScreen /></AuthProvider>)
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Email'), 'seller@example.test')
  await user.type(screen.getByLabelText('Password'), 'fixture-password')
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
}

test('signing in stores the session and renders the authenticated screen', async () => {
  vi.mocked(loginSeller).mockResolvedValue({
    token: 'fixture-session',
    user: { id: 'user-1', sellerId: 'seller-1', role: 'seller', name: 'Test Seller', email: 'seller@example.test' },
  })

  await submitLogin()

  await screen.findByRole('heading', { name: 'Test Seller' })
  expect(loginSeller).toHaveBeenCalledWith('seller@example.test', 'fixture-password')
  expect(getAccessToken()).toBe('fixture-session')
})

test('a rejected sign-in shows the error and allows a retry', async () => {
  vi.mocked(loginSeller).mockRejectedValue(new ApiError('Invalid email or password.', { status: 401 }))

  await submitLogin()

  await screen.findByText('Invalid email or password.')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign in' }).disabled).toBe(false)
  expect(getAccessToken()).toBeNull()
})
