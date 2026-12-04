import mongoose from 'mongoose'
import { Order } from '../models/Order.js'

export async function connectMongo(uri) {
  if (!uri) throw new Error('MONGODB_URI is required.')
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 })
  await Order.init()
}

export async function disconnectMongo() {
  await mongoose.disconnect()
}
