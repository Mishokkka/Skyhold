export const STANDARD_ITEM_ICON = "icons/svg/item-bag.svg";

// Verified Foundry VTT core icons (available in standard V13/V14 distributions).
export const STANDARD_RESOURCE_IMAGES = Object.freeze({
  money: "icons/commodities/currency/coins-assorted-mix-copper-silver-gold.webp",

  // Строительство
  wood: "icons/commodities/wood/lumber-stack-brown.webp",
  stone: "icons/commodities/stone/rock-pile-grey.webp",
  bricks: "icons/commodities/stone/masonry-bricks-brown.webp",
  glass: "icons/commodities/materials/glass-cube.webp",
  straw: "icons/consumables/plants/grass-dried-bundle-brown.webp",
  rope: "icons/sundries/survival/rope-coiled-tan.webp",
  marble: "icons/commodities/stone/masonry-block-cube-white.webp",
  "rare-wood": "icons/commodities/wood/log-cut-cherry-brown.webp",

  // Металлы
  "iron-ore": "icons/commodities/stone/ore-chunk-iron-black.webp",
  iron: "icons/commodities/metal/ingot-iron.webp",
  steel: "icons/commodities/metal/ingot-steel.webp",
  copper: "icons/commodities/metal/ingot-copper.webp",
  "nonferrous-metals": "icons/commodities/metal/ingot-stamped-bronze.webp",
  "rare-earth-metals": "icons/commodities/stone/ore-chunk-purple-brown.webp",
  "light-alloys": "icons/commodities/metal/ingot-teal.webp",
  "complex-alloys": "icons/commodities/metal/ingot-stamped-steel-purple.webp",
  silver: "icons/commodities/metal/ingot-silver.webp",
  gold: "icons/commodities/metal/ingot-gold.webp",

  // Текстиль и ремесло
  wool: "icons/commodities/cloth/yarn-skein-white-grey.webp",
  "plant-fiber": "icons/consumables/plants/flax-leaves-spiked-bundle-orange.webp",
  cloth: "icons/commodities/cloth/cloth-roll-tan.webp",
  pelt: "icons/commodities/leather/fur-pelt-brown.webp",
  leather: "icons/commodities/leather/leather-bolt-brown.webp",
  silk: "icons/commodities/cloth/cloth-bolt-gold-red.webp",
  tallow: "icons/sundries/lights/candle-unlit-tan.webp",
  parchment: "icons/sundries/scrolls/scroll-bound-brown-tan.webp",

  // Пищевое сырьё
  grain: "icons/consumables/grains/wheat-gold.webp",
  flour: "icons/consumables/grains/sack-rice-flour-brown.webp",
  vegetables: "icons/consumables/vegetable/root-carrot-orange.webp",
  fruits: "icons/consumables/fruit/apple-ripe-red.webp",
  meat: "icons/consumables/meat/steak-raw-red-pink.webp",
  fish: "icons/consumables/meat/fillet-fish-pink-silver-gray.webp",
  eggs: "icons/consumables/eggs/eggs-white.webp",
  milk: "icons/consumables/drinks/pitcher-dripping-white.webp",
  honey: "icons/consumables/food/honey-beehive-brown.webp",
  herbs: "icons/consumables/plants/herb-tied-bundle-green.webp",
  "animal-feed": "icons/consumables/plants/grass-bundle-green.webp",
  water: "icons/consumables/drinks/water-jug-clay-brown.webp",
  salt: "icons/consumables/food/salt-seasoning-spice-pink.webp",
  sugar: "icons/commodities/gems/powder-raw-white.webp",
  spices: "icons/consumables/food/spice-anise-pod.webp",
  hops: "icons/consumables/plants/herb-bunch-dried-leaf-green.webp",
  grapes: "icons/consumables/fruit/grapes-bunch-purple.webp",
  "cooking-oil": "icons/consumables/potions/bottle-conical-corked-yellow.webp",

  // Готовая пища
  bread: "icons/consumables/grains/bread-loaf-wheat-brown.webp",
  "food-grain": "icons/consumables/food/bowl-stew-brown.webp",
  "food-protein": "icons/consumables/food/plate-steak-grilled-brown-green.webp",
  "food-dairy": "icons/consumables/food/cheese-wedge-swiss-yellow.webp",
  "food-fruit": "icons/consumables/food/berries-cream-bowl-mint-red.webp",
  "food-vegetables": "icons/consumables/food/bowl-salad-green.webp",
  "preserved-meat": "icons/consumables/food/dried-meat-jerky-fish-red.webp",
  "canned-protein": "icons/tools/cooking/can.webp",
  "canned-fruit": "icons/consumables/food/preserves-jam-jelly-jar-brown-red.webp",
  "canned-vegetables": "icons/consumables/vegetable/cucumber-pickle-green.webp",
  "aged-cheese": "icons/consumables/food/cheese-wheel-round-yellow.webp",
  "dried-fruit": "icons/consumables/food/dried-fruit-candy-brown.webp",

  // Алкоголь
  "alcohol-brewed-cheap-weak": "icons/consumables/drinks/alcohol-beer-stein-wooden-brown.webp",
  "alcohol-brewed-fine-weak": "icons/consumables/drinks/alcohol-beer-mug-yellow.webp",
  "alcohol-brewed-cheap-strong": "icons/consumables/drinks/alcohol-beer-stein-wooden-metal-brown.webp",
  "alcohol-brewed-fine-strong": "icons/containers/barrels/barrel-hogshead-cask-oak-brown.webp",
  "alcohol-wine-cheap-weak": "icons/consumables/drinks/wine-amphora-clay-red.webp",
  "alcohol-wine-fine-weak": "icons/consumables/drinks/wine-bottle-glass-white.webp",
  "alcohol-wine-cheap-strong": "icons/consumables/drinks/wine-amphora-clay-pink.webp",
  "alcohol-wine-fine-strong": "icons/consumables/drinks/wine-amphora-cup-gray.webp",
  "alcohol-general-cheap-weak": "icons/consumables/drinks/alcohol-jar-spirits-gray.webp",
  "alcohol-general-fine-weak": "icons/consumables/drinks/alcohol-jug-spirits-brown.webp",
  "alcohol-general-cheap-strong": "icons/consumables/drinks/alcohol-spirits-bottle-green.webp",
  "alcohol-general-fine-strong": "icons/consumables/drinks/alcohol-spirits-bottle-blue.webp",

  // Промышленность
  "components-simple": "icons/tools/fasteners/nails-steel-brown.webp",
  "components-complex": "icons/commodities/tech/cog-brass.webp",
  "components-high-tech": "icons/commodities/tech/tube-chamber-lightning.webp",
  "tools-simple": "icons/tools/hand/hammer-and-nail.webp",
  "tools-complex": "icons/tools/hand/wrench-steel-grey.webp",
  "fuel-solid": "icons/commodities/stone/ore-chunk-black.webp",
  "fuel-liquid": "icons/containers/barrels/barrel-drum-steel-oil.webp",
  "chemicals-simple": "icons/tools/laboratory/mortar-powder-green.webp",
  "chemicals-complex": "icons/tools/laboratory/alembic-glass-ball-blue.webp",
  explosives: "icons/weapons/thrown/bomb-fuse-black.webp",

  // Военная экономика
  "military-supplies-simple": "icons/containers/ammunition/arrows-quiver-brown.webp",
  "military-supplies-complex": "icons/weapons/ammunition/bullets-cartridge-shell-gray.webp",
  "armament-simple": "icons/weapons/swords/sword-broad-worn.webp",
  "armament-complex": "icons/weapons/guns/gun-pistol-flintlock-metal.webp",
  "armament-elite": "icons/equipment/chest/breastplate-layered-gold.webp",

  // Медицина
  "medical-supplies": "icons/commodities/cloth/cloth-roll-worn-green-white.webp",
  medicines: "icons/consumables/potions/potion-bottle-labeled-medicine-capped-red-black.webp",

  // Бытовые товары
  "household-goods-simple": "icons/containers/kitchenware/mug-simple-wooden-brown.webp",
  "household-goods-fine": "icons/containers/kitchenware/goblet-jeweled-gold-red.webp",

  // Торговля и роскошь
  tea: "icons/consumables/drinks/tea-jug-gourd-brown.webp",
  coffee: "icons/consumables/nuts/chestnut-roasted-brown-white.webp",
  cocoa: "icons/consumables/nuts/almond-shelled-brown.webp",
  tobacco: "icons/consumables/plants/dried-herbs-leaves-brown.webp",
  gemstones: "icons/commodities/gems/gem-faceted-diamond-blue.webp",
  "art-goods": "icons/commodities/treasure/bust-carved-stone.webp",
  "tsukami-fiber": "icons/commodities/materials/material-cotton-white.webp",
  "tsukami-paper": "icons/sundries/documents/paper-plain-white.webp",

  // Кристаллы
  "crystal-dust": "icons/commodities/materials/bowl-powder-blue.webp",
  "crystal-inert": "icons/commodities/gems/gem-raw-rough-teal.webp",
  "crystal-active": "icons/commodities/gems/gem-cluster-blue-white.webp",
  "crystal-core": "icons/commodities/treasure/crystal-ball-blue-purple.webp",

  // Живой скот
  "live-cattle": "icons/creatures/mammals/livestock-cow-green.webp",
  "live-horses": "icons/environment/creatures/horse-brown.webp",
  "live-pigs": "icons/creatures/mammals/livestock-pig-green.webp",
  "live-sheep": "icons/creatures/mammals/livestock-sheep-green.webp",
  "live-goats": "icons/creatures/mammals/goat-horned-blue.webp",
  "live-poultry": "icons/creatures/birds/chicken-hen-white.webp",
  "live-rabbits": "icons/creatures/mammals/rabbit-movement-glowing-green.webp"
});

export function standardResourceImage(resourceId = "") {
  const key = String(resourceId ?? "").trim();
  return Object.hasOwn(STANDARD_RESOURCE_IMAGES, key) ? STANDARD_RESOURCE_IMAGES[key] : "";
}
