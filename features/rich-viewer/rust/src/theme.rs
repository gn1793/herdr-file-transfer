// True color SGR in the terminal's own font. No background override for prose.
pub const RESET: &str = "\x1b[0m";
pub const BODY: &str = "\x1b[0;38;2;230;230;230m";
pub const SKY: &str = "\x1b[0;38;2;163;217;255m";
pub const HEADING: &str = "\x1b[0;1;38;2;242;245;247m";
pub const MUTED: &str = "\x1b[0;38;2;163;175;191m";
pub const RULE: &str = "\x1b[0;38;2;70;81;93m";
pub const EMPH: &str = "\x1b[0;1;38;2;255;219;144m";
pub const LINK: &str = "\x1b[0;4;38;2;163;217;255m";
pub const CODE: &str = "\x1b[0;38;2;188;213;249m";
pub const KEYWORD: &str = "\x1b[0;38;2;214;170;255m";
pub const STRING: &str = "\x1b[0;38;2;169;225;182m";
pub const NUMBER: &str = "\x1b[0;38;2;255;192;142m";
pub const FUNC: &str = "\x1b[0;38;2;129;208;255m";
pub const MINT: &str = "\x1b[0;38;2;140;226;203m";
pub const EDGE: &str = "\x1b[0;38;2;99;181;162m";
pub const ACTIVE: &str = "\x1b[0;1;4;38;2;140;226;203;48;2;33;53;55m";
