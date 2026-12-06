// Doneness presets, in °F (converted where used).
// `usda` is the USDA FSIS safe minimum internal temperature for the category
// (whole beef/pork/lamb/veal and fish 145°F + 3 min rest, ground meat 160°F,
// all poultry 165°F). Presets below it are flagged in the UI.
// Pull temps for low-and-slow cuts (brisket, shoulder, ribs) are tenderness
// targets, well above the safety minimum.

export const PRESETS = [
  { group: 'Beef', label: 'Steak – rare', f: 125, usda: 145 },
  { group: 'Beef', label: 'Steak – medium-rare', f: 135, usda: 145 },
  { group: 'Beef', label: 'Steak – medium', f: 145, usda: 145 },
  { group: 'Beef', label: 'Steak – medium-well', f: 150, usda: 145 },
  { group: 'Beef', label: 'Steak – well done', f: 160, usda: 145 },
  { group: 'Beef', label: 'Brisket (probe-tender)', f: 203, usda: 145 },
  { group: 'Beef', label: 'Beef ribs', f: 203, usda: 145 },
  { group: 'Beef', label: 'Burgers / ground beef', f: 160, usda: 160 },
  { group: 'Pork', label: 'Chops / tenderloin', f: 145, usda: 145 },
  { group: 'Pork', label: 'Pork shoulder (pulled)', f: 203, usda: 145 },
  { group: 'Pork', label: 'Spare / baby back ribs', f: 198, usda: 145 },
  { group: 'Pork', label: 'Sausage / ground pork', f: 160, usda: 160 },
  { group: 'Poultry', label: 'Chicken / turkey breast', f: 165, usda: 165 },
  { group: 'Poultry', label: 'Thighs / drumsticks', f: 175, usda: 165 },
  { group: 'Poultry', label: 'Whole bird (thigh)', f: 170, usda: 165 },
  { group: 'Poultry', label: 'Ground poultry', f: 165, usda: 165 },
  { group: 'Lamb', label: 'Lamb – medium-rare', f: 135, usda: 145 },
  { group: 'Lamb', label: 'Lamb – medium', f: 145, usda: 145 },
  { group: 'Seafood', label: 'Fish (USDA)', f: 145, usda: 145 },
  { group: 'Seafood', label: 'Salmon – medium', f: 125, usda: 145 },
];

export const GRILL_PRESETS = [
  { label: 'Low & slow (225–250°F)', minF: 215, maxF: 260 },
  { label: 'Hot & fast (275–300°F)', minF: 265, maxF: 310 },
  { label: 'Roasting (325–375°F)', minF: 315, maxF: 385 },
  { label: 'Searing (450°F+)', minF: 440, maxF: 650 },
];
