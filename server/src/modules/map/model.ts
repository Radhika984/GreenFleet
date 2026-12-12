import { Schema, model } from 'mongoose';

/** Road graph nodes: intersections and way ends of the drivable network (OSM node ids). */
const roadNodeSchema = new Schema(
  {
    _id: { type: Number, required: true }, // OSM node id
    lat: { type: Number, required: true },
    lon: { type: Number, required: true },
    x: { type: Number, required: true },
    y: { type: Number, required: true },
    loc: { type: { type: String, enum: ['Point'], default: 'Point' }, coordinates: [Number] },
  },
  { versionKey: false },
);
roadNodeSchema.index({ loc: '2dsphere' });
export const RoadNode = model('RoadNode', roadNodeSchema, 'roadNodes');

/** Road graph edges: the way segment between two graph nodes. */
const roadEdgeSchema = new Schema(
  {
    from: { type: Number, required: true },
    to: { type: Number, required: true },
    wayId: { type: Number, required: true },
    lengthM: { type: Number, required: true },
    cls: { type: String, required: true, enum: ['major', 'minor'] },
    highway: { type: String, required: true },
    name: { type: String, default: null },
    ref: { type: String, default: null },
    oneway: { type: Boolean, required: true },
    speedKph: { type: Number, required: true },
    geom: { type: [[Number]], required: true }, // projected [x, y] metres, from → to
  },
  { versionKey: false },
);
roadEdgeSchema.index({ from: 1 });
roadEdgeSchema.index({ wayId: 1, from: 1, to: 1 }, { unique: true });
export const RoadEdge = model('RoadEdge', roadEdgeSchema, 'roadEdges');

export const MAP_LAYERS = ['blocks', 'parks', 'water', 'river', 'major', 'minor', 'labels'] as const;

/** Pre-projected, simplified SVG geometry per zoom level (D4). Each document < 1 MB. */
const mapLayerSchema = new Schema(
  {
    zoom: { type: Number, required: true, min: 0, max: 3 },
    layer: { type: String, required: true, enum: MAP_LAYERS },
    chunk: { type: Number, required: true },
    paths: { type: [String], default: [] },
    labels: {
      type: [
        {
          _id: false,
          x: Number,
          y: Number,
          text: String,
          kind: { type: String, enum: ['place', 'river', 'road'] },
          angle: Number,
          source: { type: String, enum: ['osm', 'wikidata'], default: 'osm' },
        },
      ],
      default: [],
    },
  },
  { versionKey: false },
);
mapLayerSchema.index({ zoom: 1, layer: 1, chunk: 1 }, { unique: true });
export const MapLayer = model('MapLayer', mapLayerSchema, 'mapLayers');
