// Fluent UI System Icons, Regular (MIT), the only icon set the design uses.
// Each is inline SVG so it takes currentColor.

import panelLeft from "@fluentui/svg-icons/icons/panel_left_16_regular.svg?raw";
import arrowLeft from "@fluentui/svg-icons/icons/arrow_left_16_regular.svg?raw";
import arrowRight from "@fluentui/svg-icons/icons/arrow_right_16_regular.svg?raw";
import zoomIn from "@fluentui/svg-icons/icons/zoom_in_16_regular.svg?raw";
import zoomOut from "@fluentui/svg-icons/icons/zoom_out_16_regular.svg?raw";
import fitWidth from "@fluentui/svg-icons/icons/arrow_autofit_width_20_regular.svg?raw";
import fitPage from "@fluentui/svg-icons/icons/page_fit_16_regular.svg?raw";
import rotateCw from "@fluentui/svg-icons/icons/arrow_rotate_clockwise_16_regular.svg?raw";
import rotateCcw from "@fluentui/svg-icons/icons/arrow_rotate_counterclockwise_16_regular.svg?raw";
import search from "@fluentui/svg-icons/icons/search_16_regular.svg?raw";
import more from "@fluentui/svg-icons/icons/more_horizontal_16_regular.svg?raw";
import dismiss from "@fluentui/svg-icons/icons/dismiss_16_regular.svg?raw";
import add from "@fluentui/svg-icons/icons/add_16_regular.svg?raw";
import subtract from "@fluentui/svg-icons/icons/subtract_16_regular.svg?raw";
import square from "@fluentui/svg-icons/icons/square_16_regular.svg?raw";
import squareMultiple from "@fluentui/svg-icons/icons/square_multiple_16_regular.svg?raw";
import document from "@fluentui/svg-icons/icons/document_16_regular.svg?raw";
import documentError from "@fluentui/svg-icons/icons/document_error_20_regular.svg?raw";
import folderOpen from "@fluentui/svg-icons/icons/folder_open_16_regular.svg?raw";
import print from "@fluentui/svg-icons/icons/print_16_regular.svg?raw";
import info from "@fluentui/svg-icons/icons/info_16_regular.svg?raw";
import settings from "@fluentui/svg-icons/icons/settings_16_regular.svg?raw";
import fullScreen from "@fluentui/svg-icons/icons/full_screen_maximize_16_regular.svg?raw";
import moon from "@fluentui/svg-icons/icons/weather_moon_16_regular.svg?raw";
import checkmark from "@fluentui/svg-icons/icons/checkmark_circle_16_regular.svg?raw";
import tocIcon from "@fluentui/svg-icons/icons/text_bullet_list_tree_16_regular.svg?raw";
import chevronUp from "@fluentui/svg-icons/icons/chevron_up_16_regular.svg?raw";
import lock from "@fluentui/svg-icons/icons/lock_closed_20_regular.svg?raw";
import copy from "@fluentui/svg-icons/icons/copy_16_regular.svg?raw";
import check from "@fluentui/svg-icons/icons/checkmark_16_regular.svg?raw";
import onePage from "@fluentui/svg-icons/icons/document_one_page_16_regular.svg?raw";
import twoPages from "@fluentui/svg-icons/icons/document_one_page_multiple_16_regular.svg?raw";
import bookOpen from "@fluentui/svg-icons/icons/book_open_16_regular.svg?raw";
import scroll from "@fluentui/svg-icons/icons/arrow_sort_down_lines_16_regular.svg?raw";
import rtl from "@fluentui/svg-icons/icons/text_direction_horizontal_right_16_regular.svg?raw";
import presenter from "@fluentui/svg-icons/icons/presenter_16_regular.svg?raw";
import reload from "@fluentui/svg-icons/icons/arrow_sync_16_regular.svg?raw";
import home from "@fluentui/svg-icons/icons/home_16_regular.svg?raw";
import bookmarkAdd from "@fluentui/svg-icons/icons/bookmark_add_20_regular.svg?raw";
import bookmark from "@fluentui/svg-icons/icons/bookmark_16_regular.svg?raw";
import highlight from "@fluentui/svg-icons/icons/highlight_16_regular.svg?raw";
import note from "@fluentui/svg-icons/icons/note_16_regular.svg?raw";
import textbox from "@fluentui/svg-icons/icons/textbox_16_regular.svg?raw";
import pin from "@fluentui/svg-icons/icons/pin_16_regular.svg?raw";
import pinOff from "@fluentui/svg-icons/icons/pin_off_16_regular.svg?raw";
import deleteIcon from "@fluentui/svg-icons/icons/delete_16_regular.svg?raw";
import pen from "@fluentui/svg-icons/icons/pen_16_regular.svg?raw";
import circle from "@fluentui/svg-icons/icons/circle_16_regular.svg?raw";
import line from "@fluentui/svg-icons/icons/line_horizontal_1_16_regular.svg?raw";
import ink from "@fluentui/svg-icons/icons/inking_tool_16_regular.svg?raw";
import stamp from "@fluentui/svg-icons/icons/approvals_app_16_regular.svg?raw";
import signature from "@fluentui/svg-icons/icons/signature_16_regular.svg?raw";
import play from "@fluentui/svg-icons/icons/play_16_regular.svg?raw";
import pause from "@fluentui/svg-icons/icons/pause_16_regular.svg?raw";
import speaker from "@fluentui/svg-icons/icons/speaker_2_16_regular.svg?raw";
import polygon from "@fluentui/svg-icons/icons/shapes_16_regular.svg?raw";
import polyline from "@fluentui/svg-icons/icons/line_style_20_regular.svg?raw";
import caret from "@fluentui/svg-icons/icons/caret_up_16_regular.svg?raw";
import redact from "@fluentui/svg-icons/icons/rectangle_landscape_16_regular.svg?raw";
import chevronDown from "@fluentui/svg-icons/icons/chevron_down_16_regular.svg?raw";

const svgs = {
  panelLeft,
  arrowLeft,
  arrowRight,
  zoomIn,
  zoomOut,
  fitWidth,
  fitPage,
  rotateCw,
  rotateCcw,
  search,
  more,
  dismiss,
  add,
  subtract,
  square,
  squareMultiple,
  document,
  documentError,
  folderOpen,
  print,
  info,
  settings,
  fullScreen,
  moon,
  checkmark,
  toc: tocIcon,
  chevronUp,
  chevronDown,
  check,
  onePage,
  twoPages,
  bookOpen,
  scroll,
  rtl,
  presenter,
  reload,
  home,
  bookmarkAdd,
  bookmark,
  highlight,
  note,
  textbox,
  pin,
  pinOff,
  lock,
  copy,
  delete: deleteIcon,
  pen,
  circle,
  line,
  ink,
  stamp,
  redact,
  polygon,
  polyline,
  caret,
  play,
  pause,
  speaker,
  signature,
};

export type IconName = keyof typeof svgs;

// <span class="i"><svg …></span>; the span sizes it (16px unless CSS says otherwise)
export function icon(name: IconName, cls = ""): HTMLSpanElement {
  const span = window.document.createElement("span");
  span.className = `i ${cls}`.trim();
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = svgs[name].replace("<svg ", '<svg fill="currentColor" ');
  return span;
}
