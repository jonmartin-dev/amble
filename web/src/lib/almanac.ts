// The one line under Today's view once the day's done: something small and true to end on.
// A day the sky does something gets that (lib/sky.ts). Otherwise it's about whoever has turned
// up in the picture just now (lib/scene.ts), or the time of year, or the moon, or nothing in
// particular. It's settled by the day, so it reads the same however often it's looked at, and
// a line doesn't come round again until the others like it have had their turn.
//
// Every line here has to be true and has to read calmly: plain words, no exclamation marks.
import { isoDate, planningDate } from './dates.ts';
import { rng, skyEvent, skyTrend, southern, yearTurn } from './sky.ts';

/** What can be in the picture, most worth a mention first, and what there is to say about each. */
export const ABOUT: [name: string, lines: string[]][] = [
  ['aurora', ['The northern lights are the sun’s wind meeting our air.']],
  ['rainbow', ['Seen from the air, a rainbow is a full circle.', 'No two people see exactly the same rainbow.']],
  ['balloon', ['The first passengers in a hot-air balloon were a sheep, a duck and a rooster.', 'A hot-air balloon can only go where the wind is going.']],
  ['kite', ['People have been flying kites for more than two thousand years.', 'The first line for a bridge over Niagara’s gorge was flown across on a kite.']],
  ['deer', ['A deer grows a new set of antlers every year.', 'Antlers are the fastest growing bone of any animal.']],
  ['fox', ['A fox’s tail is called a brush.', 'A fox can hear a mouse moving under snow.']],
  ['owl', ['An owl’s feathers have soft edges, so it flies without a sound.', 'A group of owls is called a parliament.', 'An owl can’t move its eyes, so it turns its whole head.']],
  ['tent', ['A week of camping sets your body’s clock back to the sun’s.']],
  ['dog', ['A dog’s nose print is as much its own as a fingerprint.', 'A dog’s sense of smell is thousands of times sharper than ours.']],
  ['walker', ['An amble is a walk with nowhere it has to be.', 'Someone’s out for an amble.']],
  ['rabbits', ['A happy rabbit jumps and twists in the air. It’s called a binky.', 'A rabbit can see almost all the way round without turning its head.']],
  ['sheep', ['Sheep remember each other’s faces for years.', 'A sheep’s wool never stops growing.']],
  ['fireflies', ['Each kind of firefly flashes its own pattern.', 'A firefly’s light gives off almost no heat.']],
  ['butterflies', ['Butterflies taste with their feet.', 'A butterfly’s wings are clear. The color is in tiny scales.']],
  ['geese', ['Geese take turns at the front of the V.', 'Flying in a V, each goose gets a lift from the one ahead.']],
  ['meteor', ['Most shooting stars are no bigger than a grain of sand.', 'A shooting star is a speck of dust burning up far overhead.']],
  ['cat', ['A cat spends about two thirds of its life asleep.', 'Cats can’t taste sweet things.', 'A group of kittens is called a kindle.']],
  ['mist', ['Mist is cloud that has come down to the ground.']],
  ['snowfall', ['Every snowflake has six sides.', 'Fresh snow soaks up sound, which is why it’s so quiet.', 'Snow is clear. It looks white because it scatters all the light that hits it.']],
  ['birds', ['A swift can stay in the air for ten months without landing.', 'Many small birds travel at night and steer by the stars.']],
];

// These stay for hours or days at a time, so they only get the line on some of their days.
const LINGER = new Set(['cat', 'snowfall', 'birds']);

export const SEASONS = {
  spring: [
    'Birds sing most just before sunrise in spring. It’s called the dawn chorus.',
    'Bumblebee queens are the first bees out in spring, each starting a nest alone.',
    'A cherry tree is in full blossom for about a week.',
    'Rhubarb grown in the dark grows fast enough to hear.',
    'Dandelions open in the morning and close at night.',
    'The days lengthen fastest around the spring equinox.',
    'Tulips keep growing after they’re cut.',
    'A swallow can find its way back to last year’s nest.',
    'A tree waits for enough cold days, then enough warm ones, before its buds open.',
  ],
  summer: [
    'Crickets chirp faster the warmer it gets.',
    'Young sunflowers follow the sun across the sky. Grown ones face east.',
    'The Eiffel Tower stands about a hand taller on a hot day.',
    'The smell of rain on dry ground has a name: petrichor.',
    'Tomatoes go on ripening after they’re picked. Strawberries don’t.',
    'Lightning is several times hotter than the surface of the sun.',
    'Dragonflies were flying before there were dinosaurs.',
    'A watermelon is about nine tenths water.',
    'It takes about two million flower visits to make a jar of honey.',
    'Bats are the only mammals that truly fly.',
    'Sound travels faster on a warm day.',
  ],
  autumn: [
    'The yellow in autumn leaves was there all summer, under the green.',
    'Squirrels lose track of many of the nuts they bury, and some grow into trees.',
    'Apples float because about a quarter of an apple is air.',
    'A tree lets its leaves go, sealing each stalk first.',
    'An oak is at least twenty before it makes its first acorns.',
    'Monarch butterflies fly most of the length of a continent to spend the winter.',
    'A pumpkin is a berry, as far as a botanist is concerned.',
    'Arctic terns fly from one end of the Earth to the other and back every year.',
    'Hedgehogs and dormice sleep through most of the winter.',
  ],
  winter: [
    'Honeybees keep warm in winter by shivering together around their queen.',
    'A reindeer’s eyes turn from gold in summer to blue in winter.',
    'Ladybugs spend the winter huddled together in the hundreds.',
    'Evergreens do drop their needles, a few at a time, every few years.',
    'A bear’s heart slows to about ten beats a minute in its winter sleep.',
    'Under the ice, a pond’s fish slow right down and wait for spring.',
    'Next spring’s buds are already on the trees.',
    'Cold air holds less water, which is one reason winter stars look so sharp.',
    'Some frogs spend the winter frozen and thaw out in spring.',
  ],
};

export const ANY = [
  'A group of flamingos is called a flamboyance.',
  'Octopuses have three hearts.',
  'Honey never goes off. Some has kept for three thousand years.',
  'Sea otters hold hands while they sleep so they don’t drift apart.',
  'A day on Venus is longer than its year.',
  'There are more trees on Earth than stars in our galaxy.',
  'Bananas are berries. Strawberries aren’t.',
  'Hummingbirds are the only birds that can fly backwards.',
  'Crows remember faces.',
  'Dolphins call each other by name.',
  'A sea otter keeps a favorite stone in a pocket of skin under its arm.',
  'Some penguins court with the gift of a pebble.',
  'Koalas have fingerprints much like ours.',
  'A cloud can weigh as much as a hundred elephants.',
  'Saturn is light enough that it would float in water.',
  'The dot over an i is called a tittle.',
  'A teaspoon of soil holds more living things than there are people.',
  'Moss can dry right out and come back to life with the next rain.',
  'Elephants comfort each other with a touch of the trunk.',
  'Some trees leave a gap between their crowns. It’s called crown shyness.',
  'Cows have best friends, and are calmer beside them.',
  'Rats laugh when they’re tickled.',
  'Bees tell each other where the flowers are by dancing.',
  'A snail has thousands of teeth.',
  'Puffins have been seen scratching an itch with a stick.',
  'A blue whale’s heart can slow to two beats a minute on a dive.',
  'Jupiter’s red spot is a storm that has lasted for centuries.',
  'Sunlight takes about eight minutes to get here.',
  'The moon drifts away from us about as fast as fingernails grow.',
  'Footprints on the moon will last for millions of years.',
  'On Mars, sunsets are blue.',
  'Scotland’s national animal is the unicorn.',
  'A sloth comes down from its tree about once a week.',
  'Sea otters have the thickest fur of any animal.',
  'A hedgehog has about five thousand spines.',
  'Seahorse pairs greet each other with a dance every morning.',
  'Goats pick up accents from the goats they grow up with.',
  'Pigeons can learn to tell a Monet from a Picasso.',
  'A bee has five eyes.',
  'Ducklings follow the first moving thing they see.',
  'The oldest known tree is nearly five thousand years old and still growing.',
  'A starfish has no brain and gets along fine.',
  'A tortoise can feel a touch on its shell.',
  'Parrots give their chicks names.',
  'Baby elephants suck their trunks the way babies suck their thumbs.',
  'A humpback whale’s song spreads from whale to whale across a whole ocean.',
  'Sea turtles return to the beach where they hatched.',
  'A newborn giraffe is about as tall as a grown person.',
  'Prairie dogs greet each other with a kiss.',
  'Bamboo can grow an arm’s length in a day.',
  'Oxford University is older than the Aztec empire.',
  'Red squirrels will adopt an orphaned relative.',
  'An ostrich’s eye is bigger than its brain.',
  'A group of otters on the water is called a raft.',
  'The Sahara was green grassland six thousand years ago.',
  'The Earth is closest to the sun in early January.',
];

/** The season as it looks outside, which runs a few weeks ahead of the equinoxes and solstices. */
function season(turn: number): keyof typeof SEASONS {
  if (turn >= 0.945 || turn < 0.2) return 'spring';
  if (turn < 0.447) return 'summer';
  return turn < 0.692 ? 'autumn' : 'winter';
}

/** One of some lines for a day, going through all of them before any comes round again. */
function turnOf(lines: string[], day: number) {
  const step = [37, 41, 43, 47].find((prime) => lines.length % prime !== 0)!;
  return lines[(day * step) % lines.length]!;
}

export interface LineOptions {
  south?: boolean;
  /** What's in the picture just now, as the view lists it. */
  seen?: string[];
  /** The day the line is settled for. The planning day of the moment, unless given. */
  day?: string;
}

/** Today's line. */
export function dayLine(now: Date, { south = southern(), seen = [], day = isoDate(planningDate(now)) }: LineOptions = {}) {
  const event = skyEvent(now, south);
  if (event) return event;

  const number = Math.floor(Date.parse(`${day}T12:00:00Z`) / 86_400_000);
  const about = ABOUT.find(([name]) => seen.includes(name) && (!LINGER.has(name) || rng(`${day} about ${name}`)() < 0.5));
  if (about) {
    const said = turnOf(about[1], number);
    return about[0] === 'aurora' && south ? said.replace('northern', 'southern') : said;
  }

  const kind = rng(`${day} line`)();
  if (kind < 0.2) return turnOf(skyTrend(now, south), number);
  if (kind < 0.5) return turnOf(SEASONS[season(yearTurn(now, south))], number);
  return turnOf(ANY, number);
}
