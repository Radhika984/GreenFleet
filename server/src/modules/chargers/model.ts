import { Schema, model } from 'mongoose';

/**
 * Real public charging stations only (EXT-OCM-01/03): Open Charge Map, plus OpenStreetMap
 * amenity=charging_station. Duplicates within 50 m keep the
 * OCM record. Unknown connector counts or power stay null; nothing is invented.
 * In this area OCM has no station, so all three hubs are OSM records (ODbL); each keeps its
 * source and licence, shown with the hub.
 */
const chargerSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    source: { type: String, required: true, enum: ['ocm', 'osm'] },
    sourceId: { type: String, required: true },
    /** Raw name from the source, unchanged (shown in hub details with source and licence). */
    name: { type: String, required: true },
    /** "<name> · <nearest OSM place label>" (+ " · <road>" if two would collide). */
    displayName: { type: String, required: true },
    placeLabel: { type: String, default: null },
    roadName: { type: String, default: null },
    operator: { type: String, default: null },
    lat: { type: Number, required: true },
    lon: { type: Number, required: true },
    x: { type: Number, required: true },
    y: { type: Number, required: true },
    nodeId: { type: Number, required: true },
    snapM: { type: Number, required: true },
    connectors: { type: Number, default: null },
    powerKw: { type: Number, default: null },
    address: { type: String, default: null },
    licence: { type: String, required: true },
    seededAt: { type: Date, required: true },
  },
  { versionKey: false },
);
chargerSchema.index({ source: 1, sourceId: 1 }, { unique: true });
export const Charger = model('Charger', chargerSchema, 'chargers');

/** The depot's own 8 bays (EXT-OCM-04). */
const baySchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Org', required: true },
    n: { type: Number, required: true, min: 1, max: 8 },
    state: { type: String, required: true, enum: ['free', 'reserved', 'charging', 'complete', 'fault'], default: 'free' },
    vanId: { type: Schema.Types.ObjectId, ref: 'Van', default: null },
    sessionId: { type: Schema.Types.ObjectId, default: null },
    fault: { type: String, default: null },
    powerKw: { type: Number, required: true },
  },
  { versionKey: false, timestamps: true },
);
baySchema.index({ orgId: 1, n: 1 }, { unique: true });
export const Bay = model('Bay', baySchema, 'bays');
