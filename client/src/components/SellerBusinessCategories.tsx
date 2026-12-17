import { useId } from 'react'
import type { BusinessCategorySelection } from '../api/references'

export default function SellerBusinessCategories({ options, value, onChange, disabled }: {
  options: string[]
  value: BusinessCategorySelection
  onChange: (value: BusinessCategorySelection) => void
  disabled?: boolean
}) {
  const customId = useId()
  const selected = value.businessCategories

  function select(category: string, checked: boolean) {
    onChange({
      businessCategories: checked ? [...selected, category] : selected.filter((item) => item !== category),
      otherBusinessCategory: category === 'Other' && !checked ? '' : value.otherBusinessCategory,
    })
  }

  return (
    <fieldset className="carrier-picker seller-category-picker" disabled={disabled}>
      <legend>Seller Business Categories</legend>
      <div className="carrier-options">
        {options.map((category) => (
          <label className="carrier-option" key={category}>
            <input type="checkbox" checked={selected.includes(category)}
              onChange={(event) => select(category, event.target.checked)} />
            <span>{category}</span>
          </label>
        ))}
      </div>
      {selected.includes('Other') && (
        <div className="form-grid">
          <label htmlFor={customId}>Custom business category
            <input id={customId} type="text" required maxLength={80} value={value.otherBusinessCategory}
              onChange={(event) => onChange({ ...value, otherBusinessCategory: event.target.value })} />
          </label>
        </div>
      )}
    </fieldset>
  )
}
