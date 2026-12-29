import { useCallback, useEffect, useMemo, useState } from 'react'
import { getSellers } from '../api/references'
import type { Seller } from '../api/references'
import { errorMessage } from '../utils/errorHandler'

export function useDashboardSellers(isAdmin: boolean) {
  const [sellers, setSellers] = useState<Seller[]>([])
  const [sellersLoading, setSellersLoading] = useState(isAdmin)
  const [sellersReload, setSellersReload] = useState(0)
  const [assignedSellerId, setAssignedSellerId] = useState('')
  const [sellerLoadError, setSellerLoadError] = useState<string | null>(null)
  const activeSellers = useMemo(() => sellers.filter((seller) => seller.isActive === true), [sellers])

  useEffect(() => {
    if (!isAdmin) return
    let active = true
    getSellers(sellersReload)
      .then((result) => {
        if (active) {
          setSellers(result)
          setAssignedSellerId((current) =>
            current || result.find((seller) => seller.isActive === true)?.id || '',
          )
          setSellerLoadError(null)
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setSellerLoadError(
            errorMessage(cause, 'Unable to load seller accounts.'),
          )
        }
      })
      .finally(() => {
        if (active) setSellersLoading(false)
      })
    return () => {
      active = false
    }
  }, [isAdmin, sellersReload])

  const refreshSellers = useCallback(() => {
    setSellersLoading(true)
    setSellerLoadError(null)
    setSellersReload((revision) => revision + 1)
  }, [])

  return { sellers, setSellers, activeSellers, sellersLoading, sellerLoadError, assignedSellerId,
    setAssignedSellerId, refreshSellers }
}
