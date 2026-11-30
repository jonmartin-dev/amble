// What there is to say about whoever has turned up in Today's view (lib/scene.ts lists who can),
// most worth a mention first. Every line has to be true and read calmly (see index.ts), and to
// hold north and south of the equator alike.
const about: [name: string, lines: string[]][] = [
  [
    'aurora',
    [
      'The green of an aurora comes from oxygen, about sixty miles up.',
      'An aurora’s red comes from oxygen very high up, and its purple from nitrogen.',
      'Auroras appear at both ends of the Earth at once, north and south.',
      'Aurora was the Roman goddess of the dawn.',
      'Jupiter and Saturn have auroras too.',
      'Auroras are brightest when the sun has been stormy.',
      'Astronauts on the space station look down on the aurora.',
    ],
  ],
  [
    'rainbow',
    [
      'Seen from the air, a rainbow is a full circle.',
      'No two people see exactly the same rainbow.',
      'A rainbow has no end. It moves as you do.',
    ],
  ],
  [
    'balloon',
    [
      'The first passengers in a hot-air balloon were a sheep, a duck and a rooster.',
      'A hot-air balloon can only go where the wind is going.',
      'A balloon pilot steers by rising or sinking into winds that blow different ways.',
      'By tradition, a balloon flight ends with a toast.',
    ],
  ],
  [
    'kite',
    [
      'People have been flying kites for more than two thousand years.',
      'The Wright brothers tried out their ideas on kites before they built a plane.',
      'In parts of India, a festival each January fills the sky with kites.',
      'A kite’s tail keeps it steady.',
      'The first line for a bridge over Niagara’s gorge was flown across on a kite.',
    ],
  ],
  [
    'deer',
    [
      'A newborn fawn has almost no scent.',
      'While they grow, antlers are covered in soft skin called velvet.',
      'Mice and squirrels gnaw on shed antlers for the minerals.',
      'A male deer is a buck or a stag, a female a doe or a hind, a young one a fawn.',
      'A deer can turn each ear on its own.',
    ],
  ],
  [
    'fox',
    [
      'A fox seems to use the Earth’s magnetic field to aim its pounce.',
      'A fox has whiskers on its legs as well as its face.',
      'A baby fox is called a kit.',
      'A fox’s den is called an earth.',
      'The red fox lives in more of the world than any other wild dog.',
      'A fox trots so that its back feet land in the prints of its front feet.',
    ],
  ],
  [
    'owl',
    [
      'A group of owls is called a parliament.',
      'An owl can’t move its eyes, so it turns its whole head.',
      'An owl can turn its head three quarters of the way round.',
      'Not all owls hoot. Barn owls hiss, and screech owls whinny.',
      'A tawny owl’s to-whit to-whoo is two owls: one calls and the other answers.',
      'The smallest owl is about the size of a sparrow.',
      'An owl’s face is a dish that gathers sound.',
    ],
  ],
  [
    'tent',
    [
      'Away from city lights, you can see the Milky Way with the naked eye.',
      'Canvas swells when it’s wet, which is what keeps the rain out of a tent.',
      'People were toasting marshmallows over fires by the 1890s.',
      'The word camp comes from the Latin for a field.',
      'A week of camping sets your body’s clock back to the sun’s.',
    ],
  ],
  [
    'dog',
    [
      'Dogs sweat through their paws.',
      'A dog’s wet nose helps it catch scents.',
      'Dogs have lived alongside people for at least fifteen thousand years.',
      'Puppies are born unable to see or hear.',
      'A border collie called Chaser knew the names of more than a thousand toys.',
      'A dog’s tail wags more to the right when it’s pleased to see someone.',
      'The Basenji doesn’t bark. It yodels.',
      'Dalmatian puppies are born white. The spots come later.',
      'Dogs can see blue and yellow. Red looks brownish to them.',
      'Dogs dream. You can see their paws twitch.',
    ],
  ],
  [
    'walker',
    [
      'An amble is a walk with nowhere it has to be.',
      'Someone’s out for an amble.',
      'Darwin, Dickens and Beethoven all did much of their thinking on walks.',
      'People walking together fall into step without noticing.',
      'The first people to leave Africa went on foot.',
      'In Japan, a slow walk among trees is called forest bathing.',
    ],
  ],
  [
    'rabbits',
    [
      'A rabbit can see almost all the way round without turning its head.',
      'A rabbit’s teeth never stop growing.',
      'A rabbit thumps the ground with a back foot to warn the others.',
      'A baby rabbit is called a kit.',
      'A rabbit often sleeps with its eyes open.',
      'A contented rabbit purrs by gently grinding its teeth.',
    ],
  ],
  [
    'sheep',
    [
      'Sheep remember each other’s faces for years.',
      'Wool has a wax in it called lanolin, which keeps the rain out.',
    ],
  ],
  [
    'fireflies',
    [
      'A firefly’s light gives off almost no heat.',
      'Fireflies are also called lightning bugs.',
      'The eggs of some fireflies glow.',
    ],
  ],
  [
    'butterflies',
    [
      'Butterflies taste with their feet.',
      'A butterfly can see colors that we can’t.',
      'A butterfly smells with its feelers.',
      'Antarctica is the only continent with no butterflies.',
      'A butterfly never grows. It comes out of the chrysalis full size.',
      'There were butterflies in the time of the dinosaurs.',
      'Some butterflies have ears on their wings.',
    ],
  ],
  [
    'geese',
    [
      'Geese take turns at the front of the V.',
      'Flying in a V, each goose gets a lift from the one ahead.',
      'A pair of geese usually stays together for life.',
      'Bar-headed geese fly over the Himalayas.',
      'It’s said that geese once saved Rome, by honking at raiders in the night.',
      'A young goose learns the route by following its parents.',
    ],
  ],
  [
    'meteor',
    [
      'Most shooting stars are no bigger than a grain of sand.',
      'A shooting star is over in about a second.',
      'A meteor shower is the Earth passing through the trail left by a comet.',
      'Shooting stars come in colors, depending on what they’re made of.',
      'More shooting stars fall after midnight, when your side of the Earth faces ahead.',
    ],
  ],
  [
    'cat',
    [
      'Cats can’t taste sweet things.',
      'A slow blink from a cat is a sign that it’s at ease.',
      'A cat walks with both legs of one side, then both of the other, like a camel.',
      'A cat kneads with its paws the way it did as a kitten.',
      'A cat spends a good part of its waking day washing.',
      'Cats were living with people nearly ten thousand years ago.',
      'A cat’s whiskers are about as wide as its body.',
      'A cat can’t see what’s right under its nose.',
      'A group of kittens is called a kindle.',
    ],
  ],
  [
    'mist',
    [
      'Mist forms when damp air cools just enough that it can’t hold its water.',
      'By one rule, it’s fog when you can’t see a thousand yards, and mist when you can.',
      'A valley fills with mist because cold air is heavy and runs downhill.',
    ],
  ],
  [
    'snowfall',
    [
      'Snow is clear. It looks white because it scatters all the light that hits it.',
      'A snowflake’s shape depends on how cold and damp the air was on its way down.',
      'Fresh snow soaks up sound, which is why it’s so quiet.',
    ],
  ],
  [
    'birds',
    [
      'A swift can stay in the air for ten months without landing.',
      'Some birds cross a whole ocean without a meal.',
      'Birds puff up their feathers in the cold to hold warm air.',
    ],
  ],
];
export default about;
