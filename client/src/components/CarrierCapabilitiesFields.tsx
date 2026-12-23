// import type { CarrierCapabilities } from '../api/references'

// const defaultPolicy: CarrierCapabilities = {
//   shipmentTypes: ['DOMESTIC'], originCountries: [], destinationCountries: [], services: [],
//   maximumWeightKg: null, maximumDimensions: null, restrictedProductCategories: [], restrictedHsPrefixes: [], destinationRules: {},
// }
// const restrictions = [
//   ['originCountries', 'Origin country codes'], ['destinationCountries', 'Destination country codes'],
//   ['services', 'Supported service names'], ['restrictedProductCategories', 'Restricted product categories'],
//   ['restrictedHsPrefixes', 'Restricted HS code prefixes'],
// ] as const
// const customsFields = [
//   ['incoterm', 'Incoterm'], ['senderTaxId', 'Sender tax ID'], ['receiverTaxId', 'Receiver tax ID'],
//   ['customsReference', 'Customs reference'],
// ] as const
// const documentTypes = [['commercial-invoice', 'Commercial invoice'], ['customs-declaration', 'Customs declaration']] as const

// export default function CarrierCapabilitiesFields({ value, onChange }: {
//   value?: CarrierCapabilities | null
//   onChange: (value: CarrierCapabilities | null) => void
// }) {
//   return <fieldset className="rate-fieldset shipment-fieldset">
//     <legend>Shipping capabilities</legend>
//     <div className="form-grid"><label>Route policy
//       <select value={value ? 'configured' : 'default'}
//         onChange={(event) => onChange(event.target.value === 'configured' ? defaultPolicy : null)}>
//         <option value="default">Default domestic integration</option>
//         <option value="configured">Configure supported routes and services</option>
//       </select>
//     </label></div>
//     {value && <>
//       <div className="form-grid">
//         {(['DOMESTIC', 'INTERNATIONAL'] as const).map((type) => <label className="shipment-checkbox" key={type}>
//           <input type="checkbox" checked={value.shipmentTypes.includes(type)}
//             onChange={(event) => onChange({ ...value, shipmentTypes: event.target.checked
//               ? [...value.shipmentTypes, type] : value.shipmentTypes.filter((entry) => entry !== type) })} />
//           {type === 'DOMESTIC' ? 'Domestic shipping' : 'International shipping'}
//         </label>)}
//         {restrictions.map(([key, label]) => <label key={key}>{label} (comma-separated)
//           <input value={value[key].join(',')} onChange={(event) => onChange({ ...value, [key]: event.target.value.split(',') })} />
//         </label>)}
//         <label>Maximum weight (kg)
//           <input type="number" min={0.01} max={500} step="any" value={value.maximumWeightKg ?? ''}
//             onChange={(event) => onChange({ ...value, maximumWeightKg: Number(event.target.value) || null })} />
//         </label>
//         <label className="shipment-checkbox"><input type="checkbox" checked={Boolean(value.maximumDimensions)}
//           onChange={(event) => onChange({ ...value, maximumDimensions: event.target.checked
//             ? { lengthCm: 300, widthCm: 300, heightCm: 300 } : null })} /> Set maximum dimensions</label>
//         {value.maximumDimensions && ([['lengthCm', 'length'], ['widthCm', 'width'], ['heightCm', 'height']] as const).map(([key, label]) =>
//           <label key={key}>Maximum {label} (cm)
//             <input required type="number" min={0.01} max={300} step="any" value={value.maximumDimensions?.[key] ?? ''}
//               onChange={(event) => {
//                 if (value.maximumDimensions) onChange({ ...value, maximumDimensions: {
//                   ...value.maximumDimensions, [key]: Number(event.target.value),
//                 } })
//               }} />
//           </label>)}
//       </div>
//       {value.shipmentTypes.includes('INTERNATIONAL') && [...new Set(value.destinationCountries.map((code) => code.trim().toUpperCase()))]
//         .filter((code) => /^[A-Z]{2}$/.test(code)).map((country) => {
//           const rule = value.destinationRules[country] ?? { requiredFields: [], documents: [] }
//           return <fieldset className="rate-fieldset shipment-fieldset" key={country}>
//             <legend>{country} customs requirements</legend>
//             <div className="form-grid">
//               {([['requiredFields', customsFields], ['documents', documentTypes]] as const).flatMap(([key, entries]) =>
//                 entries.map(([option, label]) => <label className="shipment-checkbox" key={option}>
//                   <input type="checkbox" checked={rule[key].includes(option)} onChange={(event) => {
//                     const entries = event.target.checked ? [...rule[key], option] : rule[key].filter((item) => item !== option)
//                     onChange({ ...value, destinationRules: { ...value.destinationRules, [country]: { ...rule, [key]: entries } } })
//                   }} /> {label}
//                 </label>))}
//             </div>
//           </fieldset>
//         })}
//     </>}
//   </fieldset>
// }
